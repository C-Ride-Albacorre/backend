import {
  Injectable,
  Logger,
  Inject,
  BadRequestException,
  forwardRef,
  ConflictException,
  NotFoundException,
  HttpException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { PrismaService } from '../../shared/services/prisma.service';
import { REDIS_CLIENT } from '../../modules/redis/redis.provider';
import { OrderStatus, AssignmentStatus, DriverStatus, DriverActivityStatus, UserStatus } from '@prisma/client';
import { NotificationType, Role } from '@prisma/client';
import axios from 'axios';
import { ZohoEmailProvider } from '../verification/providers/zoho-email.provider';
import { VendorNotificationGateway } from '../../common/map-gateway/vendor-notification.gateway';
import { MapGateway } from '../../common/map-gateway/map.gateway';
import { PushNotificationService } from '../notification/push-notification.service';
import { MessageBody } from '@nestjs/websockets';
import { ConfigService } from '@nestjs/config';
import Helper from '../../shared/utils/helpers';
import { DriverOnlineHoursService } from './driver-online-hours-service';
import { QUEUES } from '../../shared/constants';
import { NearbyDriver } from '../../shared/types';
import { DriverService } from './driver.service';
import { NotificationService } from '../notification/notification.service';
import { DriverGateway } from './web-socket/driver.gateway';
import { GodViewGateway } from '../admin/web-socket/god-view.gateway';


@Injectable()
export class DriverAssignmentService {
  public readonly logger = new Logger(DriverAssignmentService.name);
  private readonly googleMapsApiKey: string;
  private readonly driverSockets = new Map<string, string>();

  private readonly retryRadiiMeters = [10_000, 20_000];
  private readonly DEFAULT_RADIUS_METERS = 10_000;
  public readonly DRIVER_RESPONSE_TIMEOUT_SECONDS = 60;
  private readonly PENDING_CLAIM_TTL_SECONDS = 90;
  private readonly DISPATCH_RETRY_DELAY_MS = 30_000;
  private readonly ASSIGNMENT_TIMEOUT_SECONDS = 180;

  constructor(
    public prisma: PrismaService,
    @Inject(REDIS_CLIENT) public redis: Redis,
    @InjectQueue(QUEUES.DRIVER_NOTIFICATION) private notificationQueue: Queue,
    @InjectQueue(QUEUES.DRIVER_ASSIGNMENT) public assignmentQueue: Queue,
    private zohoEmailProvider: ZohoEmailProvider,
    private vendorNotificationGateway: VendorNotificationGateway,
    public mapGateway: MapGateway,
    private pushService: PushNotificationService,
    @Inject(forwardRef(() => DriverGateway))
    public readonly driverGateway: DriverGateway,
    private configService: ConfigService,
    private readonly driverOnlineHoursService: DriverOnlineHoursService,
    private readonly driverService: DriverService,
    private readonly notificationService: NotificationService,
    @InjectQueue(QUEUES.CUSTOMER_NOTIFICATION)
    private customerNotificationQueue: Queue,
    @InjectQueue(QUEUES.VENDOR_NOTIFICATION)
    private vendorNotificationQueue: Queue,

  ) {
    this.googleMapsApiKey = this.configService.get('GOOGLE_MAPS_API_KEY');
    if (!this.googleMapsApiKey) {
      this.logger.warn(
        'Google Maps API key is missing – ETA calculation will fail',
      );
    }
  }

  async initiateDriverSearch(
    orderId: string,
    vendorLocation: { lat: number; lng: number },
  ) {
    this.logger.log(`Initiating driver search for order ${orderId} at location ${JSON.stringify(vendorLocation)} lat:${vendorLocation.lat} lng:${vendorLocation.lng}`);
    try {
      this.logger.log(`Creating driver assignment record for order ${orderId}`);
      // Create assignment record
      const assignment = await this.prisma.driverAssignment.create({
        data: { orderId, assignmentStatus: AssignmentStatus.PENDING },
      });

      await this.prisma.order.update({
        where: { id: orderId },
        data: { dispatchRadiusMeters: this.DEFAULT_RADIUS_METERS },
      });

      await this.assignmentQueue.add(
        'assignment-timeout',
        { orderId },
        {
          delay: this.ASSIGNMENT_TIMEOUT_SECONDS * 1000,
          jobId: `assignment-timeout-${orderId}`,
          removeOnComplete: true,
        },
      );

      // Enqueue the search job
      this.logger.log(`Enqueuing driver search job for order ${orderId} with assignment ID ${assignment.id}`);
      await this.assignmentQueue.add(
        'search-and-notify',
        {
          orderId,
          assignmentId: assignment.id,
          vendorLocation,
          radiusMeters: this.DEFAULT_RADIUS_METERS,
          attempt: 1,
        },
        { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
      );
      this.logger.log(`Driver search initiated for order ${orderId}`);
    } catch (error) {
      this.logger.error(
        `Failed to initiate driver search for order ${orderId}`,
        error, //.stack,
      );
      throw error;
    }
  }

  async findAndNotifyDrivers(
    orderId: string,
    vendorLocation: { lat: number; lng: number },
    radiusMeters: number = this.DEFAULT_RADIUS_METERS,
    attempt: number = 1,
  ): Promise<void> {
    this.logger.log(
      `Finding nearby drivers for order ${orderId} radius=${radiusMeters}m attempt=${attempt}`,
    );

    const drivers = await this.getNearbyDrivers(
      vendorLocation.lat,
      vendorLocation.lng,
      radiusMeters,
    );

    if (!drivers.length) {
      await this.handleNoDrivers(orderId, attempt);
      return;
    }

    const dispatchLockKey = `order:${orderId}:dispatch_lock`;
    try {
      const locked = await this.redis.set(
        dispatchLockKey,
        '1',
        'EX',
        120,
        'NX',
      );
      if (!locked) {
        this.logger.log(
          `Dispatch lock already held for order ${orderId}; skipping`,
        );
        return;
      }

      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { items: { include: { store: true } } },
      });
      if (!order) {
        this.logger.error(`Order ${orderId} vanished mid-dispatch`);
        return;
      }

      // 🚨 FIX 1: Check if the triggering order is stale BEFORE dispatching
      const MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes
      const orderAge = Date.now() - order.createdAt.getTime();

      if (orderAge > MAX_AGE_MS) {
        this.logger.warn(
          `Order ${orderId} is too old (${Math.round(orderAge / 60000)}m) — skipping dispatch`,
        );
        // Optionally: mark this order as UNACCEPTED directly
        await this.handleNoDrivers(orderId, 999);
        return;
      }

      const store = order.items[0]?.store;

      const currentOrderPayload = {
        orderId,
        orderNumber: order.orderNumber,
        orderStatus: order.orderStatus,
        orderType: order.orderType ?? 'VENDOR',
        rn: 1,
        totalAmount: order.totalAmount,
        deliveryFee: order.deliveryFee,
        pickupLocation: order.pickupLocation,
        dropoffLocation: order.dropoffLocation,
        createdAt: order.createdAt,
        storeId: store?.id?.toString() ?? '',
        storeName: store?.storeName ?? 'Store',
        storeLogo: (store as any)?.storeLogo ?? '',
        storeLat: store?.latitude ?? vendorLocation.lat,
        storeLng: store?.longitude ?? vendorLocation.lng,
        distanceMeters: Number(
          Helper.calculateDistance(vendorLocation, {
            lat: store?.latitude ?? vendorLocation.lat,
            lng: store?.longitude ?? vendorLocation.lng,
          }) * 1000,
        ),
        items: [] as any[],
      };

      // Seed the current order's claim keys for every nearby driver.
      const seedPipeline = this.redis.pipeline();
      for (const driver of drivers) {
        const pendingKey = `order:${orderId}:pending:${driver.userId}`;
        seedPipeline.setex(pendingKey, this.PENDING_CLAIM_TTL_SECONDS, 'pending');
        seedPipeline.sadd(`driver:${driver.userId}:pending_claims`, orderId);
        seedPipeline.sadd(`order:${orderId}:pending_drivers`, driver.userId);
      }
      await seedPipeline.exec();

      for (const driver of drivers) {
        let otherOrders: any[] = [];
        try {
          otherOrders = await this.driverService.findAvailableOrders(
            driver.userId,
            driver.lat,
            driver.lng,
            radiusMeters / 1000,
          );
        } catch (err) {
          this.logger.warn(
            `Fallback lookup failed for driver ${driver.userId}: ${err instanceof Error ? err.message : err}`,
          );
        }

        const byId = new Map<string, any>();
        byId.set(orderId, currentOrderPayload);
        for (const o of otherOrders) {
          if (!byId.has(o.order_id)) byId.set(o.order_id, o);
        }

        // 🚨 FIX 2: Filter the final batch to remove anything older than 30 mins
        // This ensures `otherOrders` from the fallback are also filtered.
        const batch = Array.from(byId.values())
          .filter((o) => {
            const createdAt = o.createdAt instanceof Date
              ? o.createdAt
              : new Date(o.created_at ?? o.createdAt);
            return (Date.now() - createdAt.getTime()) <= MAX_AGE_MS;
          })
          .map((o) => ({
            orderId: o.order_id ?? o.orderId,
            orderNumber: o.order_number ?? o.orderNumber,
            orderStatus: o.order_status ?? o.orderStatus,
            orderType: o.order_type ?? o.orderType ?? 'VENDOR',
            rn: Number(o.rn ?? 1),
            totalAmount: Number(o.total_amount ?? o.totalAmount),
            deliveryFee: Number(o.delivery_fee ?? o.deliveryFee),
            pickupLocation: o.pickup_location ?? o.pickupLocation,
            dropoffLocation: o.dropoff_location ?? o.dropoffLocation,
            createdAt: o.created_at ?? o.createdAt,
            storeId: o.store_id ?? o.storeId,
            storeName: o.store_name ?? o.storeName,
            storeLogo: o.store_logo ?? o.storeLogo,
            storeLat: Number(o.store_lat ?? o.storeLat),
            storeLng: Number(o.store_lng ?? o.storeLng),
            distanceMeters: Number(o.distance_meters ?? o.distanceMeters),
            items: o.items ?? [],
          }));

        if (batch.length === 0) {
          this.logger.log(`No valid batch for driver ${driver.userId}, skipping emit`);
          continue;
        }

        const sent = await this.driverGateway.emitOrderBatch(
          driver.userId,
          batch,
        );

        if (!sent) {
          this.logger.log(
            `Driver ${driver.userId} offline; push fallback will deliver`,
          );
        }

        for (const o of batch) {
          await this.notificationQueue.add(
            'notify-driver',
            {
              driverId: driver.userId,
              orderId: o.orderId,
              vendorLocation: { lat: o.storeLat, lng: o.storeLng },
              storeName: o.storeName,
              totalAmount: o.totalAmount,
              orderNumber: o.orderNumber,
            },
            {
              jobId: `notify-${o.orderId}-${driver.userId}`,
              attempts: 2,
              backoff: 1000,
              removeOnComplete: true,
            },
          );

          await this.assignmentQueue.add(
            'driver-response-timeout',
            { orderId: o.orderId, driverId: driver.userId },
            {
              delay: this.DRIVER_RESPONSE_TIMEOUT_SECONDS * 1000,
              jobId: `timeout-${o.orderId}-${driver.userId}`,
              removeOnComplete: true,
            },
          );
        }
      }

      // await this.assignmentQueue.add(
      //   'assignment-timeout',
      //   { orderId },
      //   {
      //     delay: this.ASSIGNMENT_TIMEOUT_SECONDS * 1000,
      //     jobId: `assignment-timeout-${orderId}`,
      //     removeOnComplete: true,
      //   },
      // );

      this.logger.log(
        `Notified ${drivers.length} drivers for order ${orderId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed dispatch for ${orderId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Nearby drivers (PostGIS)
  // ---------------------------------------------------------------------------

  async getNearbyDrivers(
    lat: number,
    lng: number,
    radiusMeters: number,
  ): Promise<NearbyDriver[]> {
    try {
      this.logger.log(`Fetching nearby drivers for location (${lat}, ${lng}) with radius ${radiusMeters}m`);

      // Validate inputs
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new Error('Invalid coordinates provided');
      }
      if (radiusMeters <= 0) {
        throw new Error('Radius must be greater than 0');
      }

      return this.prisma.$queryRaw<NearbyDriver[]>`
      SELECT
        dp."userId" AS "userId",
        dp."latitude" AS "lat",
        dp."longitude" AS "lng",
        ST_Distance(
          ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
          ST_SetSRID(ST_MakePoint(dp."longitude", dp."latitude"), 4326)::geography
        ) AS distance
      FROM "DriverProfile" dp
      WHERE dp."status" = 'ONLINE'
        AND dp."latitude" IS NOT NULL
        AND dp."longitude" IS NOT NULL
        AND ST_DWithin(
          ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
          ST_SetSRID(ST_MakePoint(dp."longitude", dp."latitude"), 4326)::geography,
          ${radiusMeters}
        )
      ORDER BY distance ASC
      LIMIT 10
    `;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error fetching nearby drivers: ${message}`);
      throw error;
    }
  }

  async driverAccepts(orderId: string, driverId: string): Promise<boolean> {
    // --- 1. Fast pre-check (no Redis, no writes) ---
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        orderStatus: true,
        driverId: true, // reservation for manual assign; undefined/null when dispatched normally
        deliveryEtaSeconds: true,
        items: { select: { store: { select: { id: true } } } },
      },
    });

    if (!order) {
      this.logger.warn(`Order ${orderId} not found`);
      throw new NotFoundException('Order not found');
    }

    if (order.orderStatus === OrderStatus.ORDER_ASSIGNED) {
      this.logger.warn(`Order ${orderId} is already assigned`);
      throw new ConflictException({
        statusCode: 409,
        code: 'ORDER_ALREADY_ASSIGNED',
        message: 'This order has already been assigned.',
      });
    }

    if (order.orderStatus !== OrderStatus.ORDER_ACCEPTED) {
      this.logger.warn(`Order ${orderId} not available (status: ${order.orderStatus})`);
      throw new ConflictException({
        statusCode: 409,
        code: 'ORDER_NOT_AVAILABLE',
        message: `Order is not available (status: ${order.orderStatus}).`,
      });
    }

    // Manually-assigned orders are reserved for the target driver.
    if (order.driverId && order.driverId !== driverId) {
      this.logger.warn(
        `Order ${orderId} was manually assigned to another driver; rejecting ${driverId}`,
      );
      throw new ConflictException({
        statusCode: 409,
        code: 'ORDER_ASSIGNED_TO_ANOTHER_DRIVER',
        message: 'This order has been assigned to another driver.',
      });
    }

    // --- 2. Redis atomic claim ---
    const pendingKey = `order:${orderId}:pending:${driverId}`;
    const driverPendingSet = `driver:${driverId}:pending_claims`;
    const pendingDriversKey = `order:${orderId}:pending_drivers`;

    const wasNotified = await this.redis.sismember(pendingDriversKey, driverId);
    if (!wasNotified) {
      // Safe fallback: the pre-check above already rejected non-target drivers for
      // manually-assigned orders, so this only fires for legitimately-dispatched orders
      // where the notification was lost. Seed the claim and let the normal flow proceed.
      this.logger.warn(
        `Driver ${driverId} was not notified, but allowing acceptance (late acceptance)`,
      );
      const TTL_SECONDS = this.DRIVER_RESPONSE_TIMEOUT_SECONDS ?? 300;
      await this.redis.setex(pendingKey, TTL_SECONDS, 'pending');
      await this.redis.sadd(driverPendingSet, orderId);
      await this.redis.sadd(pendingDriversKey, driverId);
      await this.assignmentQueue
        .add(
          'driver-response-timeout',
          { orderId, driverId },
          {
            delay: TTL_SECONDS * 1000,
            jobId: `timeout-${orderId}-${driverId}`,
            removeOnComplete: true,
          },
        )
        .catch(() => null);
    }

    const claimed = await this.redis.del(pendingKey);
    if (!claimed) {
      this.logger.warn(`Driver ${driverId} failed to claim order ${orderId}`);
      throw new ConflictException({
        statusCode: 409,
        code: 'ORDER_CLAIM_LOST',
        message: 'This order is no longer available.',
      });
    }
    await this.redis.srem(driverPendingSet, orderId);

    // --- 3. Transaction: ORDER_ACCEPTED → ORDER_ASSIGNED ---
    try {
      await this.prisma.$transaction(
        async (tx) => {
          // A. Claim order (also clears the manual-assign reservation marker implicitly
          //    because we set driverId to the winner).
          const orderClaim = await tx.order.updateMany({
            where: {
              id: orderId,
              orderStatus: OrderStatus.ORDER_ACCEPTED,
              // Preserve the reservation guarantee at DB level too:
              OR: [{ driverId: null }, { driverId }],
            },
            data: {
              orderStatus: OrderStatus.ORDER_ASSIGNED,
              driverAssignedAt: new Date(),
              driverId,
              statusHistory: {
                push: {
                  status: OrderStatus.ORDER_ASSIGNED,
                  timestamp: new Date().toISOString(),
                  note: 'ASSIGN_DRIVER',
                  actorId: driverId,
                },
              },
            },
          });
          if (orderClaim.count !== 1) {
            throw new ConflictException({
              statusCode: 409,
              code: 'ORDER_NOT_AVAILABLE',
              message: `Order ${orderId} is no longer available for acceptance.`,
            });
          }

          // B. Ensure a PENDING assignment exists (find → create, no upsert).
          const existing = await tx.driverAssignment.findUnique({
            where: { orderId },
            select: { id: true, assignmentStatus: true },
          });
          if (!existing) {
            await tx.driverAssignment.create({
              data: { orderId, assignmentStatus: AssignmentStatus.PENDING },
            });
          } else if (
            existing.assignmentStatus !== AssignmentStatus.PENDING &&
            existing.assignmentStatus !== AssignmentStatus.ACCEPTED
          ) {
            throw new ConflictException({
              statusCode: 409,
              code: 'ASSIGNMENT_NOT_PENDING',
              message: `Assignment for order ${orderId} is no longer PENDING.`,
            });
          }

          // C. Claim assignment.
          const assignmentClaim = await tx.driverAssignment.updateMany({
            where: { orderId, assignmentStatus: AssignmentStatus.PENDING },
            data: {
              driverId,
              assignmentStatus: AssignmentStatus.ASSIGNED,
              assignedAt: new Date(),
              etaSeconds: order.deliveryEtaSeconds ?? null,
            },
          });
          if (assignmentClaim.count !== 1) {
            throw new ConflictException({
              statusCode: 409,
              code: 'ASSIGNMENT_ALREADY_CLAIMED',
              message: `Assignment for order ${orderId} is no longer PENDING.`,
            });
          }

          // D. Claim driver.
          const driverClaim = await tx.driverProfile.updateMany({
            where: { userId: driverId, status: DriverStatus.ONLINE },
            data: { status: DriverStatus.BUSY },
          });
          if (driverClaim.count !== 1) {
            throw new ConflictException({
              statusCode: 409,
              code: 'DRIVER_NOT_ONLINE',
              message: `Driver ${driverId} is no longer ONLINE.`,
            });
          }

          // E. Activity log.
          await tx.orderActivityLog.create({
            data: {
              orderId,
              actorId: driverId,
              actorRole: Role.DISPATCHER,
              action: 'DRIVER_ACCEPTED',
              fromStatus: OrderStatus.ORDER_ACCEPTED,
              toStatus: OrderStatus.ORDER_ASSIGNED,
            },
          });
        },
        { timeout: 5000, isolationLevel: 'ReadCommitted', maxWait: 2000 },
      );
    } catch (error) {
      // Conditional Redis rollback: only restore the claim if the DB still says
      // this order/assignment is available to someone.
      const state = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          orderStatus: true,
          driverId: true,
          driverAssignment: { select: { assignmentStatus: true } },
        },
      });

      const isStillAvailable =
        state?.orderStatus === OrderStatus.ORDER_ACCEPTED &&
        (!state.driverId || state.driverId === driverId) &&
        (!state.driverAssignment ||
          state.driverAssignment.assignmentStatus === AssignmentStatus.PENDING);

      if (isStillAvailable) {
        this.logger.log(`Restoring Redis claim for order ${orderId} (DB still available)`);
        await this.redis.setex(pendingKey, 300, 'pending');
        await this.redis.sadd(driverPendingSet, orderId);
        await this.redis.sadd(pendingDriversKey, driverId);
      } else {
        this.logger.warn(
          `Not restoring Redis claim for order ${orderId}; DB state is no longer available ` +
          `(status: ${state?.orderStatus}, driverId: ${state?.driverId}, ` +
          `assignment: ${state?.driverAssignment?.assignmentStatus})`,
        );
      }

      this.logger.error(
        `Transaction failed for driver ${driverId} on order ${orderId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw error; // propagate ConflictException / NotFoundException as-is
    }

    // --- 4. Post-commit work ---

    // Cancel the global assignment timeout for this order.
    await this.assignmentQueue
      .remove(`assignment-timeout-${orderId}`)
      .catch(() => null);

    // Drain all other candidates (emits order-removed to every driver in pending_drivers,
    // removes their pending keys, cancels their per-driver timeout jobs).
    await this.drainPendingCandidates(orderId).catch((err) =>
      this.logger.warn(`drainPendingCandidates failed for ${orderId}: ${err}`),
    );

    // Customer notification.
    await this.customerNotificationQueue
      .add(
        'driver-assigned',
        { orderId, driverId },
        {
          jobId: `customer-driver-assigned-${orderId}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: true,
        },
      )
      .catch((err) => this.logger.warn(`customer notification enqueue failed: ${err}`));

    // Vendor notifications (one per store).
    const storeIds = [
      ...new Set(
        order.items.map((item) => item.store?.id).filter((id): id is string => !!id),
      ),
    ];
    for (const storeId of storeIds) {
      await this.vendorNotificationQueue
        .add(
          'driver-assigned',
          { orderId, driverId, storeId },
          {
            jobId: `vendor-driver-assigned-${orderId}-${storeId}`,
            attempts: 3,
            backoff: { type: 'exponential', delay: 3000 },
            removeOnComplete: true,
          },
        )
        .catch((err) => this.logger.warn(`vendor notification enqueue failed: ${err}`));
    }

    // Tell the winning driver's app to fetch/show the assigned order.
    await this.driverGateway
      .emitAssignedOrder(driverId)
      .catch((err) => this.logger.error(`emitAssignedOrder failed for ${driverId}`, err));

    // Fire-and-forget ETA/navigation.
    this.startEtaAndNavigation(orderId, driverId).catch((err) =>
      this.logger.error(`startEtaAndNavigation failed for ${orderId}`, err),
    );

    this.logger.log(`Driver ${driverId} successfully assigned to order ${orderId}`);
    return true;
  }

  async driverAcceptsbk(orderId: string, driverId: string): Promise<boolean> {
    // --- 1. Fast pre-check ---
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        driverId: true,
        manuallyAssignedAt: true,
        orderStatus: true,
        deliveryEtaSeconds: true,
        items: {
          select: {
            store: {
              select: {
                id: true,
              },
            },
          },
        },
      },
    });
    if (!order) {
      this.logger.warn(`Order ${orderId} not found`);
      return false;
    }
    if (order.driverId) {
      this.logger.warn(`Order ${orderId} already has driver ${order.driverId}; rejecting ${driverId}`);
      return false;
    }
    if (order.manuallyAssignedAt) {
      this.logger.warn(`Order ${orderId} was manually assigned; rejecting ${driverId}`);
      return false;
    }
    if (order.orderStatus === OrderStatus.ORDER_ASSIGNED) {
      this.logger.warn(`Order ${orderId} is already assigned`);
      return false;
    }
    if (order.orderStatus !== OrderStatus.ORDER_ACCEPTED) {
      this.logger.warn(`Order ${orderId} not available (status: ${order.orderStatus})`);
      return false;
    }

    // --- 2. Redis atomic claim ---
    const pendingKey = `order:${orderId}:pending:${driverId}`;
    const driverPendingSet = `driver:${driverId}:pending_claims`;
    const pendingDriversKey = `order:${orderId}:pending_drivers`;   // ← FIXED: was notified_drivers

    // Late acceptance: driver wasn't notified, but may still accept.
    const wasNotified = await this.redis.sismember(pendingDriversKey, driverId);
    if (!wasNotified) {
      this.logger.warn(
        `Driver ${driverId} was not notified, but allowing acceptance (late acceptance)`,
      );
      const TTL_SECONDS = 300;
      await this.redis.setex(pendingKey, TTL_SECONDS, 'pending');
      await this.redis.sadd(driverPendingSet, orderId);
      await this.redis.sadd(pendingDriversKey, driverId);   // ← FIXED
      await this.assignmentQueue
        .add(
          'driver-response-timeout',
          { orderId, driverId },
          {
            delay: TTL_SECONDS * 1000,
            jobId: `timeout-${orderId}-${driverId}`,
            removeOnComplete: true,
          },
        )
        .catch(() => null);
    }

    const claimed = await this.redis.del(pendingKey);
    if (!claimed) {
      this.logger.warn(`Driver ${driverId} failed to claim order ${orderId}`);
      return false;
    }
    await this.redis.srem(driverPendingSet, orderId);

    // --- 3. Transaction ---
    try {
      await this.prisma.$transaction(
        async (tx) => {
          // A. Claim order
          const orderClaim = await tx.order.updateMany({
            where: { id: orderId, orderStatus: OrderStatus.ORDER_ACCEPTED },
            data: {
              orderStatus: OrderStatus.ORDER_ASSIGNED,
              driverAssignedAt: new Date(),
              driverId,                              // ← ADD THIS
              statusHistory: {
                push: {
                  status: OrderStatus.ORDER_ASSIGNED,
                  timestamp: new Date().toISOString(),
                  note: 'ASSIGN_DRIVER',
                  actorId: driverId,
                },
              },
            },
          });
          // if (orderClaim.count !== 1) {
          //   throw new Error(`Order ${orderId} is no longer ACCEPTED`);
          // }
          if (orderClaim.count !== 1) {
            throw new ConflictException(`Order ${orderId} is no longer ACCEPTED`);
          }



          // B. Ensure assignment exists
          await tx.driverAssignment.upsert({
            where: { orderId },
            update: {},
            create: {
              orderId,
              assignmentStatus: AssignmentStatus.PENDING,
            },
          });

          // C. Claim assignment (with ETA)
          const assignmentClaim = await tx.driverAssignment.updateMany({
            where: { orderId, assignmentStatus: AssignmentStatus.PENDING },
            data: {
              driverId,
              assignmentStatus: AssignmentStatus.ASSIGNED,
              assignedAt: new Date(),
              etaSeconds: order.deliveryEtaSeconds ?? null,
            },
          });
          if (assignmentClaim.count !== 1) {
            throw new ConflictException(`Assignment for order ${orderId} is no longer PENDING`);
          }

          // D. Claim driver
          const driverClaim = await tx.driverProfile.updateMany({
            where: { userId: driverId, status: DriverStatus.ONLINE },
            data: { status: DriverStatus.BUSY },
          });
          if (driverClaim.count !== 1) {
            throw new ConflictException(`Driver ${driverId} is no longer ONLINE`);
          }

          // E. Activity log
          await tx.orderActivityLog.create({
            data: {
              orderId,
              actorId: driverId,
              actorRole: Role.DISPATCHER,
              action: 'DRIVER_ACCEPTED',
              fromStatus: OrderStatus.ORDER_ACCEPTED,
              toStatus: OrderStatus.ORDER_ASSIGNED,
            },
          });
        },
        { timeout: 5000, isolationLevel: 'ReadCommitted', maxWait: 2000 },
      );
    } catch (error) {
      // Conditional Redis rollback
      const state = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          orderStatus: true,
          driverAssignment: { select: { assignmentStatus: true } },
        },
      });
      const isStillAvailable =
        state?.orderStatus === OrderStatus.ORDER_ACCEPTED &&
        (!state.driverAssignment ||
          state.driverAssignment.assignmentStatus === AssignmentStatus.PENDING);

      if (isStillAvailable) {
        this.logger.log(
          `Restoring Redis claim for order ${orderId} (DB still available)`,
        );
        await this.redis.setex(pendingKey, 300, 'pending');
        await this.redis.sadd(driverPendingSet, orderId);
        await this.redis.sadd(pendingDriversKey, driverId);
      } else {
        this.logger.warn(
          `Not restoring Redis claim for order ${orderId}; DB state is no longer available ` +
          `(status: ${state?.orderStatus}, assignment: ${state?.driverAssignment?.assignmentStatus})`,
        );
      }
      this.logger.error(
        `Transaction failed for driver ${driverId} on order ${orderId}`,
        error,
      );
      if (error instanceof HttpException) throw error;
      throw new ConflictException(`Could not accept order ${orderId}: ${(error as Error).message}`);

    }

    // --- 4. Post-commit work ---

    // 1. Queue customer notification
    await this.customerNotificationQueue.add(
      'driver-assigned',
      {
        orderId,
        driverId,
      },
      {
        jobId: `customer-driver-assigned-${orderId}`,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 3000,
        },
        removeOnComplete: true,
      },
    );

    // 2. Queue vendor notifications
    const storeIds = [
      ...new Set(
        order.items
          .map((item) => item.store?.id)
          .filter((id): id is string => !!id),
      ),
    ];

    for (const storeId of storeIds) {
      await this.vendorNotificationQueue.add(
        'driver-assigned',
        {
          orderId,
          driverId,
          storeId,
        },
        {
          jobId: `vendor-driver-assigned-${orderId}-${storeId}`,
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 3000,
          },
          removeOnComplete: true,
        },
      );
    }

    // --- 4. Post-commit work ---
    // Drain ALL other candidates via the shared helper.
    // This emits 'order-removed' (correct event name + payload) to every
    // driver in `pending_drivers`, removes their pending keys, cancels
    // their per-driver timeout jobs, and cleans up the whole set.
    await this.drainPendingCandidates(orderId);

    // Also cancel the global assignment-timeout (drainPendingCandidates doesn't)
    await this.assignmentQueue
      .remove(`assignment-timeout-${orderId}`)
      .catch(() => null);

    // Notify the winning driver of their assignment
    await this.driverGateway
      .emitAssignedOrder(driverId)
      .catch((err) =>
        this.logger.error(`emitAssignedOrder failed for ${driverId}`, err),
      );

    // Fire-and-forget ETA/navigation
    this.startEtaAndNavigation(orderId, driverId).catch((err) =>
      this.logger.error(`startEtaAndNavigation failed for ${orderId}`, err),
    );

    this.logger.log(`Driver ${driverId} successfully assigned to order ${orderId}`);
    return true;
  }

  async driverAcceptsOld(orderId: string, driverId: string): Promise<boolean> {
    // --- 1. Fast pre-check (read-only, not relied upon for correctness) ---
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        orderStatus: true,
        deliveryEtaSeconds: true,          // ← ADD: promised ETA captured here,
        //         written onto the assignment below
      },
    });
    if (!order) {
      this.logger.warn(`Order ${orderId} not found`);
      return false;
    }
    if (order.orderStatus === OrderStatus.ORDER_ASSIGNED) {
      this.logger.warn(`Order ${orderId} is already assigned`);
      return false;
    }
    if (order.orderStatus !== OrderStatus.ORDER_ACCEPTED) {
      this.logger.warn(`Order ${orderId} not available (status: ${order.orderStatus})`);
      return false;
    }

    // --- 2. Redis Atomic Lock (single attempt) ---
    const pendingKey = `order:${orderId}:pending:${driverId}`;
    const driverPendingSet = `driver:${driverId}:pending_claims`;
    const notifiedDriversKey = `order:${orderId}:notified_drivers`;

    // Late acceptance: allow a driver who wasn't notified to accept.
    // This is intentional – any authenticated driver who knows the order ID
    // may attempt acceptance while the order is ACCEPTED.
    const wasNotified = await this.redis.sismember(notifiedDriversKey, driverId);
    if (!wasNotified) {
      this.logger.warn(`Driver ${driverId} was not notified, but allowing acceptance (late acceptance)`);
      const TTL_SECONDS = 300;
      await this.redis.setex(pendingKey, TTL_SECONDS, 'pending');
      await this.redis.sadd(driverPendingSet, orderId);
      await this.redis.sadd(notifiedDriversKey, driverId);
      await this.assignmentQueue.add(
        'driver-response-timeout',
        { orderId, driverId },
        { delay: TTL_SECONDS * 1000, jobId: `timeout-${orderId}-${driverId}`, removeOnComplete: true }
      ).catch(() => null);
    }

    const claimed = await this.redis.del(pendingKey);
    if (!claimed) {
      this.logger.warn(`Driver ${driverId} failed to claim order ${orderId}`);
      return false;
    }
    await this.redis.srem(driverPendingSet, orderId);

    // --- 3. Database Transaction (all transitions conditional) ---
    try {
      await this.prisma.$transaction(async (tx) => {
        // A. Claim order
        const orderClaim = await tx.order.updateMany({
          where: { id: orderId, orderStatus: OrderStatus.ORDER_ACCEPTED },
          data: {
            orderStatus: OrderStatus.ORDER_ASSIGNED,
            driverAssignedAt: new Date(),
            statusHistory: {
              push: {
                status: OrderStatus.ORDER_ASSIGNED,
                timestamp: new Date().toISOString(),
                note: 'ASSIGN_DRIVER',
                actorId: driverId,
              },
            },
          },
        });
        if (orderClaim.count !== 1) {
          throw new Error(`Order ${orderId} is no longer ACCEPTED`);
        }

        // B. Ensure assignment exists
        await tx.driverAssignment.upsert({
          where: { orderId },
          update: {},
          create: {
            orderId,
            assignmentStatus: AssignmentStatus.PENDING,
          },
        });

        // C. Claim assignment — this is where the ETA gets stamped
        const assignmentClaim = await tx.driverAssignment.updateMany({
          where: { orderId, assignmentStatus: AssignmentStatus.PENDING },
          data: {
            driverId,
            assignmentStatus: AssignmentStatus.ASSIGNED,
            assignedAt: new Date(),
            etaSeconds: order.deliveryEtaSeconds ?? null,   // ← ADD
          },
        });
        if (assignmentClaim.count !== 1) {
          throw new Error(`Assignment for order ${orderId} is no longer PENDING`);
        }

        // D. Claim driver
        const driverClaim = await tx.driverProfile.updateMany({
          where: { userId: driverId, status: DriverStatus.ONLINE },
          data: { status: DriverStatus.BUSY },
        });
        if (driverClaim.count !== 1) {
          throw new Error(`Driver ${driverId} is no longer ONLINE`);
        }

        // E. Activity log
        await tx.orderActivityLog.create({
          data: {
            orderId,
            actorId: driverId,
            actorRole: Role.DISPATCHER,
            action: 'DRIVER_ACCEPTED',
            fromStatus: OrderStatus.ORDER_ACCEPTED,
            toStatus: OrderStatus.ORDER_ASSIGNED,
          },
        });
      }, { timeout: 5000, isolationLevel: 'ReadCommitted', maxWait: 2000 });

    } catch (error) {
      // Conditional Redis rollback
      const state = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          orderStatus: true,
          driverAssignment: { select: { assignmentStatus: true } },
        },
      });
      const isStillAvailable =
        state?.orderStatus === OrderStatus.ORDER_ACCEPTED &&
        (!state.driverAssignment || state.driverAssignment.assignmentStatus === AssignmentStatus.PENDING);

      if (isStillAvailable) {
        this.logger.log(`Restoring Redis claim for order ${orderId} (DB still available)`);
        await this.redis.setex(pendingKey, 300, 'pending');
        await this.redis.sadd(driverPendingSet, orderId);
      } else {
        this.logger.warn(
          `Not restoring Redis claim for order ${orderId}; DB state is no longer available ` +
          `(status: ${state?.orderStatus}, assignment: ${state?.driverAssignment?.assignmentStatus})`
        );
      }
      this.logger.error(`Transaction failed for driver ${driverId} on order ${orderId}`, error);
      throw error;
    }

    // --- 4. Post-commit work (capture driverIds once) ---
    const driverIds = await this.redis.smembers(notifiedDriversKey);

    const postCommitTasks = [
      // Cleanup Redis & queue jobs
      (async () => {
        for (const id of driverIds) {
          await this.assignmentQueue.remove(`timeout-${orderId}-${id}`).catch(() => null);
        }
        await this.assignmentQueue.remove(`assignment-timeout-${orderId}`).catch(() => null);
        await this.redis.del(notifiedDriversKey);
      })(),

      // Notify all drivers to remove the order
      (async () => {
        for (const id of driverIds) {
          this.driverGateway?.emitToDriver(id, 'remove-order', {
            orderId,
            assignedDriverId: driverId,
            reason: 'ASSIGNED',
            timestamp: new Date().toISOString(),
          });
        }
      })(),

      // Notify the winning driver of their assigned order
      (async () => {
        await this.driverGateway.emitAssignedOrder(driverId);
      })(),

      // Fire-and-forget ETA/navigation
      (async () => {
        await this.startEtaAndNavigation(orderId, driverId);
      })(),
    ];

    await Promise.allSettled(postCommitTasks).then(results => {
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          this.logger.error(`Post-commit task ${idx} failed: ${result.reason}`);
        }
      });
    });

    this.logger.log(`Driver ${driverId} successfully assigned to order ${orderId}`);
    return true;
  }

  async driverAcceptsWithoutETA(orderId: string, driverId: string): Promise<boolean> {
    // --- 1. Fast pre-check (read-only, not relied upon for correctness) ---
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { orderStatus: true },
    });
    if (!order) {
      this.logger.warn(`Order ${orderId} not found`);
      return false;
    }
    if (order.orderStatus === OrderStatus.ORDER_ASSIGNED) {
      this.logger.warn(`Order ${orderId} is already assigned`);
      return false;
    }
    if (order.orderStatus !== OrderStatus.ORDER_ACCEPTED) {
      this.logger.warn(`Order ${orderId} not available (status: ${order.orderStatus})`);
      return false;
    }

    // --- 2. Redis Atomic Lock (single attempt) ---
    const pendingKey = `order:${orderId}:pending:${driverId}`;
    const driverPendingSet = `driver:${driverId}:pending_claims`;
    const notifiedDriversKey = `order:${orderId}:notified_drivers`;

    // Late acceptance: allow a driver who wasn't notified to accept.
    // This is intentional – any authenticated driver who knows the order ID
    // may attempt acceptance while the order is ACCEPTED.
    const wasNotified = await this.redis.sismember(notifiedDriversKey, driverId);
    if (!wasNotified) {
      this.logger.warn(`Driver ${driverId} was not notified, but allowing acceptance (late acceptance)`);
      const TTL_SECONDS = 300;
      await this.redis.setex(pendingKey, TTL_SECONDS, 'pending');
      await this.redis.sadd(driverPendingSet, orderId);
      await this.redis.sadd(notifiedDriversKey, driverId);
      await this.assignmentQueue.add(
        'driver-response-timeout',
        { orderId, driverId },
        { delay: TTL_SECONDS * 1000, jobId: `timeout-${orderId}-${driverId}`, removeOnComplete: true }
      ).catch(() => null);
    }

    const claimed = await this.redis.del(pendingKey);
    if (!claimed) {
      this.logger.warn(`Driver ${driverId} failed to claim order ${orderId}`);
      return false;
    }
    await this.redis.srem(driverPendingSet, orderId);

    // --- 3. Database Transaction (all transitions conditional) ---
    try {
      await this.prisma.$transaction(async (tx) => {
        // A. Claim order
        const orderClaim = await tx.order.updateMany({
          where: { id: orderId, orderStatus: OrderStatus.ORDER_ACCEPTED },
          data: {
            orderStatus: OrderStatus.ORDER_ASSIGNED,
            driverAssignedAt: new Date(),
            statusHistory: {
              push: {
                status: OrderStatus.ORDER_ASSIGNED,
                timestamp: new Date().toISOString(),
                note: 'ASSIGN_DRIVER',
                actorId: driverId,
              },
            },
          },
        });
        if (orderClaim.count !== 1) {
          throw new Error(`Order ${orderId} is no longer ACCEPTED`);
        }

        // B. Ensure assignment exists
        await tx.driverAssignment.upsert({
          where: { orderId },
          update: {},
          create: {
            orderId,
            assignmentStatus: AssignmentStatus.PENDING,

          },
        });

        // C. Claim assignment
        const assignmentClaim = await tx.driverAssignment.updateMany({
          where: { orderId, assignmentStatus: AssignmentStatus.PENDING },
          data: {
            driverId,
            assignmentStatus: AssignmentStatus.ASSIGNED,
            assignedAt: new Date(),
          },
        });
        if (assignmentClaim.count !== 1) {
          throw new Error(`Assignment for order ${orderId} is no longer PENDING`);
        }

        // D. Claim driver
        const driverClaim = await tx.driverProfile.updateMany({
          where: { userId: driverId, status: DriverStatus.ONLINE },
          data: { status: DriverStatus.BUSY },
        });
        if (driverClaim.count !== 1) {
          throw new Error(`Driver ${driverId} is no longer ONLINE`);
        }



        // E. Activity log
        await tx.orderActivityLog.create({
          data: {
            orderId,
            actorId: driverId,
            actorRole: Role.DISPATCHER,
            action: 'DRIVER_ACCEPTED',
            fromStatus: OrderStatus.ORDER_ACCEPTED,
            toStatus: OrderStatus.ORDER_ASSIGNED,
          },
        });
      }, { timeout: 5000, isolationLevel: 'ReadCommitted', maxWait: 2000 });

    } catch (error) {
      // Conditional Redis rollback
      const state = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          orderStatus: true,
          driverAssignment: { select: { assignmentStatus: true } },
        },
      });
      const isStillAvailable =
        state?.orderStatus === OrderStatus.ORDER_ACCEPTED &&
        (!state.driverAssignment || state.driverAssignment.assignmentStatus === AssignmentStatus.PENDING);

      if (isStillAvailable) {
        this.logger.log(`Restoring Redis claim for order ${orderId} (DB still available)`);
        await this.redis.setex(pendingKey, 300, 'pending');
        await this.redis.sadd(driverPendingSet, orderId);
      } else {
        this.logger.warn(
          `Not restoring Redis claim for order ${orderId}; DB state is no longer available ` +
          `(status: ${state?.orderStatus}, assignment: ${state?.driverAssignment?.assignmentStatus})`
        );
      }
      this.logger.error(`Transaction failed for driver ${driverId} on order ${orderId}`, error);
      throw error;
    }

    // --- 4. Post‑commit work (capture driverIds once) ---
    const driverIds = await this.redis.smembers(notifiedDriversKey);

    const postCommitTasks = [
      // Cleanup Redis & queue jobs
      (async () => {
        for (const id of driverIds) {
          await this.assignmentQueue.remove(`timeout-${orderId}-${id}`).catch(() => null);
        }
        await this.assignmentQueue.remove(`assignment-timeout-${orderId}`).catch(() => null);
        await this.redis.del(notifiedDriversKey);
      })(),

      // Notify all drivers to remove the order
      (async () => {
        for (const id of driverIds) {
          this.driverGateway?.emitToDriver(id, 'remove-order', {
            orderId,
            assignedDriverId: driverId,
            reason: 'ASSIGNED',
            timestamp: new Date().toISOString(),
          });
        }
      })(),

      // Notify the winning driver of their assigned order
      (async () => {
        await this.driverGateway.emitAssignedOrder(driverId);
      })(),

      // Fire‑and‑forget ETA/navigation
      (async () => {
        await this.startEtaAndNavigation(orderId, driverId);
      })(),
    ];

    await Promise.allSettled(postCommitTasks).then(results => {
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          this.logger.error(`Post‑commit task ${idx} failed: ${result.reason}`);
        }
      });
    });

    this.logger.log(`Driver ${driverId} successfully assigned to order ${orderId}`);
    return true;
  }


  private async scheduleEtaJob(orderId: string, driverId: string, leg: 'to-vendor' | 'to-customer') {
    const jobSchedulerId = `eta-${orderId}`;

    // Remove any existing scheduler for this order
    await this.assignmentQueue.removeJobScheduler(jobSchedulerId).catch(() => null);

    // Add the new scheduler
    await this.assignmentQueue.add(
      'update-eta',
      { orderId, driverId, leg }, // job data
      {
        repeat: {
          every: 5000,   ///10000, // every 10 seconds
          key: jobSchedulerId, // uniquely identifies the scheduler
        },
        jobId: jobSchedulerId, // same as key to avoid duplicate jobs
        removeOnComplete: true,
        removeOnFail: false,
      }
    );
    this.logger.log(`Scheduled ETA job for order ${orderId}, leg: ${leg}`);
  }

  async startEtaAndNavigation(orderId: string, driverId: string) {
    try {
      this.logger.log(`Starting ETA and navigation for order ${orderId} with driver ${driverId}`);
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { items: { include: { store: true } } },
      });
      if (!order) throw new Error('Order not found');

      const driver = await this.prisma.driverProfile.findUnique({ where: { userId: driverId } });
      if (!driver?.latitude || !driver?.longitude) throw new Error('Driver location missing');

      const pickupLocation = order.pickupLocation as any;
      const store = order.items[0]?.store;
      const vendorLat = store?.latitude ?? pickupLocation?.latitude ?? pickupLocation?.lat;
      const vendorLng = store?.longitude ?? pickupLocation?.longitude ?? pickupLocation?.lng;
      this.logger.log(`Determined vendor location for order ${orderId}: lat ${vendorLat}, lng ${vendorLng}`);
      if (!vendorLat || !vendorLng) throw new Error('Vendor location missing');

      const origin = { lat: driver.latitude, lng: driver.longitude };
      const destination = { lat: vendorLat, lng: vendorLng };
      this.logger.log(`Calculating route from driver (${origin.lat}, ${origin.lng}) to vendor (${destination.lat}, ${destination.lng}) for order ${orderId}`);

      const { durationSec, polyline } = await this.getRouteDetails(origin, destination);

      // Store leg state in Redis (TTL 2 hours)
      await this.redis.setex(`order:${orderId}:leg`, 7200, 'to-vendor');
      await this.redis.setex(`order:${orderId}:destination`, 7200, JSON.stringify(destination));
      await this.redis.setex(`order:${orderId}:polyline`, 7200, polyline);

      // Emit initial data
      await this.mapGateway.emitEta(orderId, durationSec, 'to-vendor');
      await this.mapGateway.emitPolyline(orderId, polyline, 'to-vendor');
      await this.mapGateway.emitDriverLocation(orderId, {
        lat: driver.latitude,
        lng: driver.longitude,
        heading: 0,
      });

      // Schedule periodic ETA updates (every 10 seconds)
      this.logger.log(`Scheduling periodic ETA updates for order ${orderId}`);

      await this.scheduleEtaJob(orderId, driverId, 'to-vendor');

      this.logger.log(`Navigation started for order ${orderId}, ETA ${durationSec}s`);
    } catch (error) {
      this.logger.error(`Failed to start navigation for order ${orderId}`, error instanceof Error ? error.stack : String(error));
      await this.sendGenericAlert(orderId, 'Navigation temporarily unavailable');
    }
  }

  async switchToCustomerLeg(orderId: string, driverId: string): Promise<void> {
    this.logger.log(`Switching order ${orderId} to customer leg for driver ${driverId}`);

    // Fetch order and driver with required fields
    const [order, driver] = await Promise.all([
      this.prisma.order.findUnique({
        where: { id: orderId },
        select: { dropoffLocation: true, orderStatus: true },
      }),
      this.prisma.driverProfile.findUnique({
        where: { userId: driverId },
        select: { latitude: true, longitude: true },
      }),
    ]);

    if (!order) throw new Error(`Order ${orderId} not found`);
    if (!driver?.latitude || !driver?.longitude) {
      throw new Error(`Driver ${driverId} has no valid location`);
    }

    const dropoff = order.dropoffLocation as { latitude: number; longitude: number } | null;
    if (!dropoff?.latitude || !dropoff?.longitude) {
      throw new Error(`Order ${orderId} has no valid dropoff location`);
    }

    // Verify order state (optional)
    if (order.orderStatus !== OrderStatus.PICKED_UP && order.orderStatus !== OrderStatus.ORDER_ASSIGNED) {
      this.logger.warn(`Switching leg for order ${orderId} in unexpected status: ${order.orderStatus}`);
    }

    // Calculate route to customer
    const origin = { lat: driver.latitude, lng: driver.longitude };
    const destination = { lat: dropoff.latitude, lng: dropoff.longitude };
    const { durationSec, polyline } = await this.getRouteDetailsWithRetry(origin, destination, 2);

    const TTL_SECONDS = 6 * 3600; // 6 hours

    // Update Redis atomically
    const multi = this.redis.multi();
    multi.setex(`order:${orderId}:leg`, TTL_SECONDS, 'to-customer');
    multi.setex(`order:${orderId}:destination`, TTL_SECONDS, JSON.stringify(destination));
    if (polyline) {
      multi.setex(`order:${orderId}:polyline`, TTL_SECONDS, polyline);
    } else {
      multi.setex(`order:${orderId}:polyline`, TTL_SECONDS, '');
    }
    await multi.exec();

    // Emit initial ETA & polyline to frontend
    await this.mapGateway.emitEta(orderId, durationSec, 'to-customer');
    if (polyline) {
      await this.mapGateway.emitPolyline(orderId, polyline, 'to-customer');
    }

    // ✅ Schedule recurring ETA job (unified method)
    await this.scheduleEtaJob(orderId, driverId, 'to-customer');

    // After emitting initial ETA and polyline, and scheduling the job:
    const driverLoc = { lat: driver.latitude, lng: driver.longitude };
    this.lastPolylineUpdate.set(orderId, driverLoc); // reset tracker

    this.logger.log(`Switched order ${orderId} to customer leg, ETA ${durationSec}s`);
  }


  // inside DriverAssignmentService

  public async getRouteDetails(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
  ): Promise<{ durationSec: number; polyline: string }> {
    this.logger.log(
      `Getting route details from (${origin.lat}, ${origin.lng}) to (${destination.lat}, ${destination.lng})`,
    );

    if (!this.googleMapsApiKey) {
      this.logger.warn(
        'Google Maps API key not configured, using fallback for route details',
      );

      return {
        durationSec: this.estimateEtaFallback(origin, destination),
        polyline: '',
      };
    }

    try {
      this.logger.log('Calling Google Routes API for route details');

      const url =
        'https://routes.googleapis.com/directions/v2:computeRoutes';

      const requestBody = {
        origin: {
          location: {
            latLng: {
              latitude: origin.lat,
              longitude: origin.lng,
            },
          },
        },
        destination: {
          location: {
            latLng: {
              latitude: destination.lat,
              longitude: destination.lng,
            },
          },
        },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        polylineQuality: 'HIGH_QUALITY',
        polylineEncoding: 'ENCODED_POLYLINE',
      };

      const response = await axios.post(url, requestBody, {
        timeout: 8000,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.googleMapsApiKey,
          'X-Goog-FieldMask':
            'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
        },
      });

      this.logger.log(
        `Received response from Routes API: status ${response.status}`,
      );

      const route = response.data.routes?.[0];

      if (!route) {
        throw new Error(
          `No route found. Response: ${JSON.stringify(response.data)}`,
        );
      }

      // Routes API returns duration as a string, e.g. "325s"
      const durationSec = Number.parseFloat(
        route.duration?.replace('s', ''),
      );

      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        this.logger.warn(
          `Invalid duration in Routes API response: ${route.duration}`,
        );
        throw new Error('No valid duration in Routes API response');
      }

      const polyline =
        route.polyline?.encodedPolyline ?? '';

      if (!polyline) {
        this.logger.warn('Routes API returned an empty polyline');
      }

      this.logger.log(
        `Route successfully retrieved. Duration: ${durationSec}s, Distance: ${route.distanceMeters}m, Polyline length: ${polyline.length}`,
      );

      return {
        durationSec,
        polyline,
      };
    } catch (error) {
      this.logger.warn(
        `Routes API failed, using fallback`,
        error instanceof Error ? error.stack : String(error),
      );

      return {
        durationSec: this.estimateEtaFallback(origin, destination),
        polyline: '',
      };
    }
  }

  public async getRouteDetailsOld(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
  ): Promise<{ durationSec: number; polyline: string }> {
    this.logger.log(`Getting route details from (${origin.lat}, ${origin.lng}) to (${destination.lat}, ${destination.lng})`);
    if (!this.googleMapsApiKey) {
      // Fallback: no polyline, approximate duration
      this.logger.warn(`Google Maps API key not configured, using fallback for route details`);
      const durationSec = this.estimateEtaFallback(origin, destination);
      return { durationSec, polyline: '' };
    }

    try {
      this.logger.log(`Calling Google Maps Directions API for route details`);
      const url = `https://maps.googleapis.com/maps/api/directions/json?origin=${origin.lat},${origin.lng}&destination=${destination.lat},${destination.lng}&key=${this.googleMapsApiKey}`;
      const response = await axios.get(url, { timeout: 8000 });
      this.logger.log(`Received response from Directions API: status ${response.status}`);

      this.logger.log(
        `Directions response: ${JSON.stringify(response.data)}`,
      );
      if (response.data.status !== 'OK') {
        throw new Error(
          `Directions API returned ${response.data.status}: ${response.data.error_message ?? ''
          }`,
        );
      }
      const route = response.data.routes?.[0];
      this.logger.log(`Getting route: ${response.data} - ${route}`)
      //if (!route) throw new Error('No route found');

      if (!route) {
        throw new Error(
          `No route found. Response: ${JSON.stringify(response.data)}`,
        );
      }
      const leg = route?.legs?.[0];
      if (!leg?.duration?.value) {
        this.logger.warn(`Invalid duration in API response for: ${JSON.stringify(leg?.duration)}`);
        throw new Error('No valid duration in API response');
      }
      return {
        durationSec: leg.duration.value,
        polyline: route.overview_polyline?.points ?? '',
      };
    } catch (error) {
      this.logger.warn(`Directions API failed, using fallback`, error instanceof Error ? error.stack : String(error));
      const durationSec = this.estimateEtaFallback(origin, destination);
      return { durationSec, polyline: '' };
    }
  }


  private estimateEtaFallback(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }): number {
    const R = 6371000; // Earth radius in meters
    const φ1 = origin.lat * Math.PI / 180;
    const φ2 = destination.lat * Math.PI / 180;
    const Δφ = (destination.lat - origin.lat) * Math.PI / 180;
    const Δλ = (destination.lng - origin.lng) * Math.PI / 180;
    const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
      Math.cos(φ1) * Math.cos(φ2) *
      Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const distanceMeters = R * c;
    // Assume 40 km/h average urban speed (more realistic)
    const speedMps = 11.111; // 40 km/h
    return Math.round(distanceMeters / speedMps);
  }


  private async getRouteDetailsWithRetry(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
    retries = 2
  ): Promise<{ durationSec: number; polyline: string }> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        return await this.getRouteDetails(origin, destination);
      } catch (error) {
        if (attempt === retries) {
          this.logger.warn(`Route API failed after ${retries} attempts, using fallback`, error);
          const durationSec = this.estimateEtaFallback(origin, destination);
          return { durationSec, polyline: '' };
        }
        // Exponential backoff before retry
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
      }
    }
    // Fallback (should never reach here)
    return { durationSec: this.estimateEtaFallback(origin, destination), polyline: '' };
  }

  // ---------------------------------------------------------------------------
  // No drivers → retry ladder → cancel
  // ---------------------------------------------------------------------------


  async handleNoDrivers(orderId: string, attempt: number = 1): Promise<void> {
    this.logger.warn(
      `handleNoDrivers called for ${orderId}, attempt=${attempt}`,
    );

    const maxRetries = this.retryRadiiMeters.length;

    // ---- retry ladder ----
    if (attempt <= maxRetries) {
      const radius = this.retryRadiiMeters[attempt - 1];

      try {
        await this.prisma.order.update({
          where: { id: orderId },
          data: { dispatchRadiusMeters: radius },
        });

        await this.redis.del(`order:${orderId}:dispatch_lock`).catch(() => { });

        this.logger.log(
          `Retrying driver search for ${orderId} at ${radius}m (attempt ${attempt})`,
        );
        await this.assignmentQueue.add(
          'retry-driver-search',
          { orderId, radius, attempt: attempt + 1 },
          {
            delay: this.DISPATCH_RETRY_DELAY_MS,
            jobId: `retry-${orderId}-${attempt}`,
            removeOnComplete: true,
          },
        );
      } catch (err) {
        this.logger.error(
          `handleNoDrivers retry ladder failed for ${orderId} at attempt ${attempt}: ${err instanceof Error ? err.stack : err
          }`,
        );
        throw err;  // let BullMQ retry the job
      }
      return;
    }

    // ---- retries exhausted → UNACCEPTED ----
    this.logger.error(
      `No drivers after ${maxRetries} retries for ${orderId}; marking UNACCEPTED`,
    );

    let marked = false;
    try {
      marked = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.order.updateMany({
          where: { id: orderId, orderStatus: OrderStatus.ORDER_ACCEPTED },
          data: {
            orderStatus: OrderStatus.UNACCEPTED,
            unacceptedAt: new Date(),
            statusHistory: {
              push: {
                status: OrderStatus.UNACCEPTED,
                timestamp: new Date().toISOString(),
                note: 'NO_DRIVERS_AFTER_RETRIES',
                actorId: 'system',
                actorRole: 'DISPATCHER',
              },
            },
          },
        });
        if (updated.count !== 1) return false;

        await tx.driverAssignment.updateMany({
          where: { orderId, assignmentStatus: AssignmentStatus.PENDING },
          data: { assignmentStatus: AssignmentStatus.FAILED },
        });

        await tx.orderActivityLog.create({
          data: {
            orderId,
            actorId: 'system',
            actorRole: 'DISPATCHER' as any,
            action: 'NO_DRIVERS_AFTER_RETRIES',
            toStatus: OrderStatus.UNACCEPTED,
            reason: 'No available drivers after multiple attempts',
          },
        });

        return true;
      });
    } catch (err) {
      // 🚨 This is where you'll now SEE the real error instead of silence.
      this.logger.error(
        `Failed to mark ${orderId} as UNACCEPTED: ${err instanceof Error ? err.stack : err
        }`,
      );
      throw err;
    }

    if (!marked) {
      this.logger.debug(
        `Order ${orderId} already resolved; skipping UNACCEPTED side-effects`,
      );
      return;
    }

    // Drain pending candidates (which also emits order-removed)
    await this.drainPendingCandidates(orderId);

    // Notify admins (best-effort)
    try {
      await this.notificationService.sendUnacceptedAlert(orderId);
    } catch (err) {
      this.logger.error(
        `sendUnacceptedAlert failed for ${orderId}: ${err instanceof Error ? err.message : err
        }`,
      );
    }

    // Emit UNACCEPTED status to customer
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { statusHistory: true },
      });
      this.mapGateway.emitOrderStatus(
        orderId,
        OrderStatus.UNACCEPTED,
        order?.statusHistory ?? [],
      );
    } catch (err) {
      this.logger.warn(
        `emitOrderStatus(UNACCEPTED) failed for ${orderId}: ${err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  // Inside DriverAssignmentService
  private async sendOrderCancelled(orderId: string, reason?: string): Promise<void> {
    try {
      // Fetch order with customer details
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { user: { select: { id: true, email: true, firstName: true } } },
      });
      if (!order) {
        this.logger.warn(`Order ${orderId} not found for cancellation notification`);
        return;
      }

      const customerId = order.userId;
      const orderNumber = order.orderNumber;
      const body = reason
        ? `Your order #${orderNumber} has been cancelled. Reason: ${reason}`
        : `Your order #${orderNumber} has been cancelled.`;

      // 1. Create in-app notification
      await this.prisma.notification.create({
        data: {
          userId: customerId,
          type: NotificationType.ORDER_STATUS,
          title: 'Order Cancelled',
          body,
          data: { orderId, orderNumber, reason },
        },
      });

      // 2. Send email
      if (order.user?.email) {
        await this.zohoEmailProvider.sendEmail(
          order.user.email,
          `Order #${orderNumber} Cancelled`,
          `<p>${body}</p><p>If you have any questions, please contact support.</p>`,
        );
      }

      // 3. Send push notification (if you have a customer push service)
      if (this.pushService && typeof this.pushService.sendToCustomer === 'function') {
        await this.pushService.sendToCustomer(customerId, {
          title: 'Order Cancelled',
          body,
          data: { orderId },
          priority: 'high',
          sound: 'default',
        });
      } else {
        this.logger.debug(`Push notification not sent – sendToCustomer not implemented`);
      }

      this.logger.log(`Cancellation notification sent for order ${orderId}`);
    } catch (error) {
      this.logger.error(`Failed to send cancellation notification for order ${orderId}`, error instanceof Error ? error.stack : String(error));
      // Do not throw – non-critical
    }
  }

  /**
   * Notify all admins/dispatchers that no driver is available for an order.
   * Sends email + creates in‑app notification.
   */
  async notifyDispatcherNoDrivers(orderId: string): Promise<void> {
    try {
      // Fetch order details for context
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { orderNumber: true, totalAmount: true, userId: true },
      });
      if (!order) {
        this.logger.warn(
          `Order ${orderId} not found when notifying dispatchers`,
        );
        return;
      }

      // Fetch all users with role ADMIN or DISPATCHER
      const dispatchers = await this.prisma.user.findMany({
        where: { role: { in: [Role.ADMIN, Role.DISPATCHER] }, isActive: true },
        select: { id: true, email: true, firstName: true },
      });

      if (dispatchers.length === 0) {
        this.logger.warn(
          `No active admin/dispatcher users found for order ${orderId}`,
        );
        return;
      }

      // Create a database notification for each dispatcher
      const notificationPromises = dispatchers.map((dispatcher) =>
        this.prisma.notification.create({
          data: {
            userId: dispatcher.id,
            type: NotificationType.DRIVER_ASSIGNMENT,
            title: 'No Driver Available',
            body: `Order #${order.orderNumber} (₦${order.totalAmount}) has no nearby drivers. Please take action.`,
            data: {
              orderId,
              orderNumber: order.orderNumber,
              type: 'no_drivers',
            },
          },
        }),
      );

      // Send email to each dispatcher
      const emailPromises = dispatchers.map((dispatcher) =>
        this.zohoEmailProvider.sendEmail(
          dispatcher.email,
          'Urgent: No Driver Available for Order',
          `
            <h2>No Driver Found</h2>
            <p>Order #${order.orderNumber} (Amount: ₦${order.totalAmount}) has no available drivers within the search radius.</p>
            <p>Please log in to the admin dashboard to manually assign a driver or expand the search area.</p>
            <a href="${process.env.ADMIN_PANEL_URL}/orders/${orderId}">View Order</a>
          `,
        ),
      );

      await Promise.all([...notificationPromises, ...emailPromises]);

      // Optional: Send a WebSocket event to all connected admin/dispatcher clients
      // (if you have an admin gateway)
      // await this.adminGateway.emitNoDriversAlert(orderId, order.orderNumber);

      this.logger.log(
        `Notified ${dispatchers.length} dispatchers about order ${orderId} having no drivers`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to notify dispatchers for order ${orderId}`,
        error,
      );
      // Do not throw – non‑critical failure
    }
  }

  /**
   * Send a generic alert to both vendor and customer (and optionally dispatcher).
   * Used for fallback messages like "Navigation temporarily unavailable".
   */
  async sendGenericAlert(orderId: string, message: string): Promise<void> {
    try {
      // Fetch order details with vendor and customer
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: {
          items: { include: { store: { select: { userId: true } } } },
          user: { select: { id: true, email: true, firstName: true } },
        },
      });
      if (!order) {
        this.logger.warn(`Order ${orderId} not found for generic alert`);
        return;
      }

      // Get vendor IDs (unique stores)
      const vendorIds = [
        ...new Set(
          order.items.map((item) => item.store?.userId).filter(Boolean),
        ),
      ];

      // Prepare notification data
      const notificationData = {
        orderId,
        orderNumber: order.orderNumber,
        alertMessage: message,
      };

      // 1. Create in‑app notifications for customer
      if (order.user?.id) {
        await this.prisma.notification.create({
          data: {
            userId: order.user.id,
            type: NotificationType.ORDER_STATUS,
            title: 'Order Alert',
            body: message,
            data: notificationData,
          },
        });
      }

      // 2. Create in‑app notifications for each vendor
      for (const vendorId of vendorIds) {
        await this.prisma.notification.create({
          data: {
            userId: vendorId,
            type: NotificationType.ORDER_STATUS,
            title: 'Order Alert',
            body: message,
            data: notificationData,
          },
        });
      }

      // 3. Send real‑time WebSocket events (if gateways are available)
      if (order.user?.id) {
        // Assuming you have a customer gateway
        // await this.customerGateway.sendAlert(order.user.id, message);
      }
      for (const vendorId of vendorIds) {
        this.vendorNotificationGateway.sendToVendor(vendorId, 'order-alert', {
          orderId,
          message,
          priority: 'high',
          sound: 'alert.wav',
        });
      }

      // 4. Optionally also send email for critical alerts (e.g., navigation failure)
      const isCritical =
        message.toLowerCase().includes('unavailable') ||
        message.toLowerCase().includes('failed');
      if (isCritical) {
        // Send email to customer
        if (order.user?.email) {
          await this.zohoEmailProvider.sendEmail(
            order.user.email,
            `Order #${order.orderNumber} Alert`,
            `<p>${message}</p><p>We are working to resolve the issue. Please check the app for updates.</p>`,
          );
        }
        // Send email to vendors
        for (const vendorId of vendorIds) {
          const vendor = await this.prisma.user.findUnique({
            where: { id: vendorId },
            select: { email: true },
          });
          if (vendor?.email) {
            await this.zohoEmailProvider.sendEmail(
              vendor.email,
              `Order #${order.orderNumber} Alert`,
              `<p>${message}</p><p>Please monitor the order in your vendor portal.</p>`,
            );
          }
        }
      }

      this.logger.log(`Generic alert sent for order ${orderId}: "${message}"`);
    } catch (error) {
      this.logger.error(
        `Failed to send generic alert for order ${orderId}`,
        error, //.stack,
      );
      // Swallow – non‑critical
    }
  }

  /**
   * Notify driver about a new delivery request (push + in-app).
   * Called from DriverNotificationProcessor.
   */
  async sendDriverPickupAlert(
    driverId: string,
    orderId: string,
    vendorLocation: any,
  ): Promise<void> {
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { orderNumber: true, pickupLocation: true },
      });
      if (!order) return;

      await this.prisma.notification.create({
        data: {
          userId: driverId,
          type: NotificationType.DRIVER_ASSIGNMENT,
          title: 'New Delivery Request',
          body: `Order #${order.orderNumber} - Tap to accept or decline`,
          data: { orderId, vendorLocation, orderNumber: order.orderNumber },
        },
      });

      // Push notification (FCM/APNS) – integrate with your push service
      await this.pushService.sendToDriver(driverId, {
        title: 'New Order',
        body: 'A New Order has been placed',
        data: { orderId, vendorLocation, orderNumber: order.orderNumber },
        priority: 'high',
        sound: 'default',

      });
    } catch (error) {
      this.logger.error(
        `Failed to send driver pickup alert for order ${orderId}`,
        error,
      );
    }
  }

  /**
   * Notify vendor that a new order has been placed.
   */
  async sendVendorOrderPlaced(
    vendorId: string,
    orderId: string,
    orderNumber: string,
  ): Promise<void> {
    await this.prisma.notification.create({
      data: {
        userId: vendorId,
        type: NotificationType.VENDOR_ACTION_REQUIRED,
        title: 'New Order',
        body: `Order #${orderNumber} requires your action`,
        data: { orderId, orderNumber },
      },
    });
    this.vendorNotificationGateway.sendToVendor(vendorId, 'order-placed', {
      orderId,
      orderNumber,
    });
  }

  async handleDriverLocation(
    @MessageBody() data: { driverId: string; orderId: string; lat: number; lng: number; heading: number }
  ) {

    this.logger.log('Storing latest location on redis & DB')
    // Store latest location (Redis or DB)
    await this.redis.geoadd('driver:locations', data.lng, data.lat, data.driverId);


    // Optional: update driver profile
    await this.prisma.driverProfile.update({
      where: { userId: data.driverId },
      data: {
        latitude: data.lat,
        longitude: data.lng,
      },
    });

    this.logger.log('Forward to customer tracking the order')
    // Forward to customer tracking the order
    this.mapGateway.emitDriverLocation(data.orderId, { lat: data.lat, lng: data.lng, heading: data.heading });


  }

  private lastPolylineUpdate: Map<string, { lat: number; lng: number }> = new Map();

  async updateDriverLocation(driverId: string, orderId: string, lat: number, lng: number, heading: number) {
    this.logger.log(`Updating Driver location... driverId: ${driverId}, orderId: ${orderId}, lat: ${lat}, lng: ${lng}, heading: ${heading}`);

    // Store in Redis
    await this.redis.geoadd('driver:locations', lng, lat, driverId);
    await this.redis.setex(`driver:${driverId}:loc`, 30, JSON.stringify({ lat, lng, heading }));
    if (orderId) await this.redis.setex(`driver:${driverId}:order`, 3600, orderId);

    // Update DB (optional)
    try {
      await this.prisma.driverProfile.update({
        where: { userId: driverId },
        data: { latitude: lat, longitude: lng },
      });
    } catch (dbError) {
      this.logger.warn(`Failed to update driver location in DB: ${dbError}`);
    }

    // Forward to customer via WebSocket
    await this.mapGateway.emitDriverLocation(orderId, { lat, lng, heading });

    // If orderId is missing, try to get it from Redis
    if (!orderId) {
      const storedOrder = await this.redis.get(`driver:${driverId}:order`);
      if (storedOrder) {
        orderId = storedOrder;
        this.logger.debug(`Using stored order ${orderId} for driver ${driverId}`);
      } else {
        this.logger.debug(`No active order for driver ${driverId}, skipping polyline update`);
        // Still forward driver location to any customer that might be tracking (but orderId is needed for room)
        return; // skip polyline update
      }
    }

    // 🔥 POLYLINE UPDATE ON MOVEMENT THRESHOLD
    if (orderId) {
      const last = this.lastPolylineUpdate.get(orderId);
      const current = { lat, lng };
      const threshold = 30; // meters

      if (last) {
        const distance = Helper.calculateDistance(current, last);
        if (distance > threshold) {
          await this.emitUpdatedPolyline(orderId, driverId, current);
          this.lastPolylineUpdate.set(orderId, current);
        }
      } else {
        // First update after leg switch – emit immediately
        await this.emitUpdatedPolyline(orderId, driverId, current);
        this.lastPolylineUpdate.set(orderId, current);
      }
    }
  }

  private async emitUpdatedPolyline(orderId: string, driverId: string, currentLoc: { lat: number; lng: number }) {
    // Determine current leg
    const legKey = `order:${orderId}:leg`;
    const leg = (await this.redis.get(legKey)) as 'to-vendor' | 'to-customer' || 'to-vendor';

    // Get destination based on leg
    let destination: { lat: number; lng: number };
    if (leg === 'to-vendor') {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { items: { include: { store: true } } },
      });
      const store = order?.items[0]?.store;
      const pickup = order?.pickupLocation as any;
      destination = {
        lat: store?.latitude ?? pickup?.latitude ?? pickup?.lat,
        lng: store?.longitude ?? pickup?.longitude ?? pickup?.lng,
      };
    } else {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { dropoffLocation: true },
      });
      const dropoff = order?.dropoffLocation as any;
      destination = {
        lat: dropoff?.latitude ?? dropoff?.lat,
        lng: dropoff?.longitude ?? dropoff?.lng,
      };
    }

    // Recalculate route
    const { durationSec, polyline } = await this.getRouteDetails(currentLoc, destination);
    await this.mapGateway.emitEta(orderId, durationSec, leg);
    if (polyline) {
      await this.mapGateway.emitPolyline(orderId, polyline, leg);
      await this.redis.setex(`order:${orderId}:polyline`, 3600, polyline);
    }
  }


  async stopEtaUpdates(orderId: string): Promise<void> {
    const schedulerId = `eta-${orderId}`;
    await this.assignmentQueue.removeJobScheduler(schedulerId).catch(() => {
      // Scheduler may not exist – that's fine
      this.logger.debug(`No scheduler found for ${schedulerId}`);
    });
  }

  setDriverSocket(driverId: string, socketId: string) {
    this.driverSockets.set(driverId, socketId);
  }

  removeDriverSocket(driverId: string) {
    this.driverSockets.delete(driverId);
  }

  // Replace the old push‑only notification with WebSocket + push
  async notifyDriverViaWebSocket(driverId: string, orderId: string, vendorLocation: any, etaSeconds: number) {
    // Emit WebSocket event if driver is connected

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: {
            store: true,
          },
        },
      },
    });

    const store = order?.items[0]?.store;
    const orderData = {
      orderId,
      orderNumber: order?.orderNumber || orderId,
      vendorLocation,
      storeId: store?.id?.toString() || '',
      storeName: store?.storeName || 'Store',
      storeLogo: (store as any)?.storeLogo || '',
      deliveryFee: order?.deliveryFee || 0,
      totalAmount: order?.totalAmount || 0,
      orderType: order?.orderType || 'DELIVERY',
      pickupLocation: order?.pickupLocation || { lat: 0, lng: 0 },
      dropoffLocation: order?.dropoffLocation || { lat: 0, lng: 0 },
      storeLat: store?.latitude ?? vendorLocation.lat,
      storeLng: store?.longitude ?? vendorLocation.lng,
      distance: Helper.calculateDistance(vendorLocation, order?.pickupLocation || { lat: 0, lng: 0 }),
      createdAt: order?.createdAt || new Date(),
    };

    if (this.driverSockets.has(driverId)) {
      const sent = await this.driverGateway.emitNewOrderRequest(
        driverId,
        orderId,
        order?.orderStatus || OrderStatus.ORDER_ACCEPTED,
        {
          ...orderData,
        },
      );
    }
    // Also send push notification (FCM) as fallback
    await this.pushService.sendToDriver(driverId, {
      title: 'New Delivery Request',
      body: `Order #${orderId} – ${Math.ceil(etaSeconds / 60)} min away`,
      data: { orderId, type: 'delivery_request' },
      priority: 'high',
      sound: 'default',
    });
  }


  // ---------------------------------------------------------------------------
  // Retry wave
  // ---------------------------------------------------------------------------

  async tryNextDriver(
    orderId: string,
    radius?: number,
    attempt?: number,
  ): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { include: { store: true } } },
    });
    if (!order || order.orderStatus !== OrderStatus.ORDER_ACCEPTED) {
      this.logger.debug(`Order ${orderId} no longer ACCEPTED; skipping retry`);
      return;
    }

    const store = order.items[0]?.store;
    const vendorLocation = {
      lat: store?.latitude ?? (order.pickupLocation as any)?.lat,
      lng: store?.longitude ?? (order.pickupLocation as any)?.lng,
    };
    if (!vendorLocation.lat || !vendorLocation.lng) {
      this.logger.error(
        `Cannot retry ${orderId}: no store coordinates available`,
      );
      return;
    }

    await this.findAndNotifyDrivers(
      orderId,
      vendorLocation,
      radius ?? order.dispatchRadiusMeters ?? this.DEFAULT_RADIUS_METERS,
      attempt ?? 1,
    );
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  async drainPendingCandidates(orderId: string): Promise<void> {
    try {
      const candidates = await this.redis.smembers(
        `order:${orderId}:pending_drivers`,
      );

      for (const d of candidates) {
        // ✅ Correct event name — matches mobile app listener
        // ✅ Correct payload shape — mobile app reads `payload.order_id`
        this.driverGateway.emitOrderRemoved(d, orderId);

        await this.assignmentQueue
          .remove(`timeout-${orderId}-${d}`)
          .catch(() => { });
      }

      if (candidates.length) {
        const pipeline = this.redis.pipeline();
        for (const d of candidates) {
          pipeline.del(`order:${orderId}:pending:${d}`);
          pipeline.srem(`driver:${d}:pending_claims`, orderId);
        }
        pipeline.del(`order:${orderId}:pending_drivers`);
        await pipeline.exec();
      }

      await this.redis.del(`order:${orderId}:dispatch_lock`).catch(() => { });
    } catch (err) {
      this.logger.warn(
        `drainPendingCandidates(${orderId}) failed: ${err instanceof Error ? err.message : err
        }`,
      );
    }
  }


  async drainPendingCandidatesold(orderId: string): Promise<void> {
    try {
      const candidates = await this.redis.smembers(
        `order:${orderId}:pending_drivers`,
      );

      // Notify each candidate that the order is no longer available
      for (const d of candidates) {
        this.driverGateway.emitOrderRemoved(d, orderId);
        await this.assignmentQueue
          .remove(`timeout-${orderId}-${d}`)
          .catch(() => { });
      }

      if (candidates.length) {
        const pipeline = this.redis.pipeline();
        for (const d of candidates) {
          pipeline.del(`order:${orderId}:pending:${d}`);
          pipeline.srem(`driver:${d}:pending_claims`, orderId);
        }
        pipeline.del(`order:${orderId}:pending_drivers`);
        await pipeline.exec();
      }

      await this.redis.del(`order:${orderId}:dispatch_lock`).catch(() => { });
    } catch (err) {
      this.logger.warn(
        `drainPendingCandidates(${orderId}) failed: ${err instanceof Error ? err.message : err
        }`,
      );
    }
  }


  async updateDriverStatus(
    driverId: string,
    status: DriverStatus,
  ): Promise<void> {
    const currentDriver = await this.prisma.driverProfile.findUnique({
      where: { userId: driverId },
      select: {
        status: true,
        user: {
          select: {
            status: true,
          },
        },
      },
    });


    if (!currentDriver) {
      throw new NotFoundException(`Driver ${driverId} not found`);
    }

    const oldStatus = currentDriver.status;
    const accountStatus = currentDriver.user.status;

      // Check account approval
  if (accountStatus !== UserStatus.ACTIVE) {
    throw new ForbiddenException(
      `Your account is ${accountStatus.toLowerCase()}. You must be approved before going online.`,
    );
  }

    if (oldStatus === status) {
      this.logger.debug(`Driver ${driverId} already ${status}, no-op`);
      return;
    }

    // Suspended and rejected drivers cannot change their status
    if (
      oldStatus === DriverStatus.SUSPENDED ||
      oldStatus === DriverStatus.REJECTED
    ) {
      throw new ForbiddenException(
        `Your account is ${oldStatus.toLowerCase()}. Contact support for assistance.`,
      );
    }

    // Only approved drivers can go online
    if (
      status === DriverStatus.ONLINE &&
      accountStatus !== UserStatus.ACTIVE
      // oldStatus !== DriverStatus.OFFLINE //&&
      // oldStatus !== UserStatus.ACTIVE//DriverStatus.APPROVED //APROVED
    ) {
      throw new ForbiddenException(
        'Your account must be approved before going online.',
      );
    }

    if (status === DriverStatus.ONLINE && oldStatus !== DriverStatus.APPROVED) {
      throw new ForbiddenException(
        'Only approved drivers can go online.',
      );
    }

    // Cannot go offline while handling an order
    if (
      status === DriverStatus.OFFLINE &&
      oldStatus === DriverStatus.BUSY
    ) {
      throw new BadRequestException(
        'Cannot go offline while handling an order',
      );
    }

    const { count } = await this.prisma.driverProfile.updateMany({
      where: {
        userId: driverId,
        status: oldStatus,
      },
      data: { status },
    });

    if (count === 0) {
      throw new ConflictException(
        'Driver status changed concurrently, please retry',
      );
    }

    await this.safeTrackStatusChange(driverId, oldStatus, status);

    try {
      if (status === DriverStatus.OFFLINE) {
        await this.cleanupDriverPendingClaims(driverId);
        await this.redis.srem('online_drivers', driverId);
      } else if (status === DriverStatus.ONLINE) {
        await this.redis.sadd('online_drivers', driverId);
      }
    } catch (err) {
      this.logger.error(
        `Redis side-effects failed for driver ${driverId} → ${status}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }

    this.logger.log(`Driver ${driverId} status: ${oldStatus} → ${status}`);
  }

  async updateDriverStatusBK(driverId: string, status: DriverStatus): Promise<void> {
    // 1. Validate transition
    const currentDriver = await this.prisma.driverProfile.findUnique({
      where: { userId: driverId },
      select: { status: true },
    });
    if (!currentDriver) {
      throw new NotFoundException(`Driver ${driverId} not found`);
    }

    const oldStatus = currentDriver.status;

    if (oldStatus === status) {
      this.logger.debug(`Driver ${driverId} already ${status}, no-op`);
      return;
    }

    if (status === DriverStatus.OFFLINE && oldStatus === DriverStatus.BUSY) {
      this.logger.warn(`Driver ${driverId} attempted to go offline while BUSY`);
      throw new BadRequestException('Cannot go offline while handling an order');
    }

    // 2. Persist the status change (conditional to avoid lost updates)
    const { count } = await this.prisma.driverProfile.updateMany({
      where: { userId: driverId, status: oldStatus },
      data: { status },
    });
    if (count === 0) {
      throw new ConflictException('Driver status changed concurrently, please retry');
    }

    // 3. Hours tracking — best-effort, never fails the request
    await this.safeTrackStatusChange(driverId, oldStatus, status);

    // 4. Redis side-effects — best-effort, logged
    try {
      if (status === DriverStatus.OFFLINE) {
        await this.cleanupDriverPendingClaims(driverId);
        // await this.redis.srem('online_drivers', driverId);
      } else if (status === DriverStatus.ONLINE) {
        await this.redis.sadd('online_drivers', driverId);
      }
    } catch (err) {
      this.logger.error(
        `Redis side-effects failed for driver ${driverId} → ${status}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }

    this.logger.log(`Driver ${driverId} status: ${oldStatus} → ${status}`);
  }

  private async safeTrackStatusChange(
    driverId: string,
    oldStatus: DriverStatus,
    newStatus: DriverStatus,
  ): Promise<void> {
    const svc = this.driverOnlineHoursService as any;
    if (typeof svc?.onDriverStatusChange !== 'function') {
      this.logger.error(
        `DriverOnlineHoursService.onDriverStatusChange missing (ctor=${svc?.constructor?.name}). ` +
        `Hours not tracked for ${driverId} ${oldStatus}→${newStatus}. Check build/deploy.`,
      );
      return;
    }
    try {
      await svc.onDriverStatusChange(driverId, oldStatus, newStatus);
    } catch (err) {
      this.logger.error(
        `onDriverStatusChange failed for ${driverId} ${oldStatus}→${newStatus}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }
  }


  private async cleanupDriverPendingClaims(driverId: string) {
    const orderIds = await this.redis.smembers(`driver:${driverId}:pending_claims`);
    for (const orderId of orderIds) {
      const key = `order:${orderId}:pending`;
      const claimant = await this.redis.get(key);
      if (claimant === driverId) {
        await this.redis.del(key);
      }
      await this.redis.srem(`driver:${driverId}:pending_claims`, orderId);
    }
  }


  // driver-assignment.service.ts (or driver.service.ts)
  async getAssignedOrders(driverId: string): Promise<any[]> {
    return this.prisma.order.findMany({
      where: {
        driverAssignment: {
          driverId,
          assignmentStatus: AssignmentStatus.ASSIGNED,
        },
        orderStatus: OrderStatus.ORDER_ASSIGNED,
      },
      include: {
        items: { include: { store: true } },
        driverAssignment: true,
      },
      orderBy: { driverAssignedAt: 'desc' },
    });
  }

  async removeEtaScheduler(orderId: string) {
    const jobSchedulerId = `eta-${orderId}`;
    await this.assignmentQueue.removeJobScheduler(jobSchedulerId).catch(() => null);
    this.logger.log(`Removed ETA scheduler for order ${orderId}`);
  }


  async removeEtaSchedulerNew(orderId: string): Promise<void> {
    // Replace with your actual ETA scheduler teardown. Best-effort.
    await this.redis.del(`order:${orderId}:eta_scheduler`).catch(() => { });
  }

  // src/modules/driver/driver-assignment.service.ts

  async updateDriverActivityStatus(
    driverId: string,
    activityStatus: DriverActivityStatus,
  ): Promise<void> {
    await this.prisma.driverProfile.update({
      where: { userId: driverId },
      data: { activityStatus },
    });
  }
}


