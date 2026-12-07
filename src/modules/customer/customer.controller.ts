import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiBody,
  ApiNotFoundResponse,
  ApiParam,
  ApiOkResponse,
  ApiResponse,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/auth.guard';
import { CustomerService } from './customer.service';
import { StoreDiscoveryService } from './store-discovery.service';
import { SaveLocationDto } from './dto/location.dto';
import { CreateOrderDto } from './dto/order.dto';
import { InitializePaymentDto } from './dto/payment.dto';
import { MonnifyService } from '../payment/monnify.service';
import { OrderService } from '../order/order.service';
import { Roles } from '../../common/decorators/role.decorator';
import { UserRole } from '../../shared/enums';
import { GetStoresQueryDto } from './dto/get-store.dto';
import { StoreResponseDto } from './dto/store-response.dto';
import { GetNearbyStoresQueryDto } from './dto/near-by-store.dto';
import { RolesGuard } from '../../common/guards/role.guard';
import { Public } from '../../common/decorators/public.decorator';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { GetUserOrdersDto } from './dto/get-user-orders.dto';
import { GetHomeFeedDto } from './dto/get-home-feed.dto';

@ApiTags('Customer')
@Controller('customer')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.CUSTOMER)
@ApiBearerAuth()
export class CustomerController {
  constructor(
    private readonly customerService: CustomerService,
    private readonly storeDiscoveryService: StoreDiscoveryService,
    private readonly orderService: OrderService,
    private readonly monnifyService: MonnifyService,
  ) {}

  // ==================== LOCATION ====================

  @Post('location')
  @ApiOperation({ summary: 'Save customer location (prompted at first login)' })
  // @ApiBody({ type: SaveLocationDto })
  @ApiBody({
    description: 'Enter address',
    required: true,
    schema: {
      example: { address: '12 Allen Avenue, Lekki, Lagos' },
    },
  })
  async saveLocation(@Request() req, @Body() dto: SaveLocationDto) {
    return this.customerService.saveLocation(req.user.id, dto);
  }

  @Get('locations')
  @ApiOperation({ summary: 'Get customer saved locations' })
  async getLocations(@Request() req) {
    return this.customerService.getUserLocations(req.user.id);
  }

  // ==================== DISCOVERY ====================
  @Public()
  @Get('categories')
  @ApiOperation({ summary: 'Get all categories with subcategories' })
  async getCategories() {
    return this.customerService.getCategories();
  }


  @Public()
  @Get('stores')
  @ApiOperation({
    summary: 'Get stores (optionally filter by category, subcategory & products)',
    description:
      'Fetch stores. Optionally filter by category, subcategory, store, product, location, radius, search, and pagination.',
  })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'subcategoryId', required: false, type: String })
  @ApiQuery({ name: 'storeId', required: false, type: String })
  @ApiQuery({ name: 'lat', required: false, type: Number })
  @ApiQuery({ name: 'lng', required: false, type: Number })
  @ApiQuery({ name: 'radiusKm', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({
    description: 'Stores fetched successfully',
    type: [StoreResponseDto],
  })
  async getStores(
    @Query() query: GetStoresQueryDto,
  ): Promise<PaginatedStoreResponse> {
    return this.storeDiscoveryService.getStores(query);
  }

  @Public()
  @Get('stores/nearby')
  @ApiOperation({
    summary: 'Get nearby stores (optionally search by name/address/product)',
    description:
      'Fetch stores based on proximity to user. Optionally filter by search query. Uses user location if provided, otherwise falls back to saved address.',
  })
  @ApiQuery({
    name: 'lat',
    required: false,
    type: Number,
    description: 'User latitude',
  })
  @ApiQuery({
    name: 'lng',
    required: false,
    type: Number,
    description: 'User longitude',
  })
  @ApiQuery({
    name: 'radiusKm',
    required: false,
    type: Number,
    description: 'Radius in km',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Search by store name, address, description, or product',
  })
  @ApiOkResponse({
    description: 'Nearby stores fetched successfully',
    type: [StoreResponseDto],
  })
  async getNearbyStores(
    @Query() query: GetNearbyStoresQueryDto,
  ) {
    return this.storeDiscoveryService.getNearbyStores(query);
  }

  @Public()
  @Get('subcategories/category/:categoryId')
  @ApiOperation({ summary: 'Get subcategories by category with store counts' })
  async getSubcategoriesByCategory(@Param('categoryId') categoryId: string) {
    return this.storeDiscoveryService.getSubcategoriesWithStoreCount(
      categoryId,
    );
  }

  @Public()
  @Get('stores/:storeId')
  @ApiOperation({ summary: 'Get store details with products' })
  async getStoreDetails(@Param('storeId') storeId: string) {
    return this.storeDiscoveryService.getStoreWithProducts(storeId);
  }

  @Public()
  @Get('products/:productId')
  @ApiOperation({ summary: 'Get product details' })
  async getProductDetails(@Param('productId') productId: string) {
    return this.storeDiscoveryService.getProductDetails(productId);
  }

  @Public()
  @Get('packages')
  @ApiOperation({ summary: 'Get packages and documents' })
  @ApiQuery({ name: 'type', enum: ['PACKAGE', 'DOCUMENT'], required: false })
  async getPackages(@Query('type') type?: 'PACKAGE' | 'DOCUMENT') {
    return this.customerService.getPackages(type);
  }

  @Public()
  @Get('vendor-address/:storeId')
  @Roles(UserRole.CUSTOMER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get vendor address by store ID',
    description:
      'Retrieves the vendor address associated with a specific store',
  })
  @ApiParam({
    name: 'storeId',
    description: 'Store UUID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiOkResponse({
    description: 'Vendor address retrieved successfully',
  })
  @ApiNotFoundResponse({
    description: 'Store or Vendor not found',
  })
  async getVendorAddressByStore(@Param('storeId') storeId: string) {
    return this.customerService.getVendorAddressByStore(storeId);
  }

  // ==================== ORDER ====================

  @Post('orders')
  @ApiOperation({ summary: 'Create order from cart' })
  async createOrder(@Request() req, @Body() dto: CreateOrderDto) {
    return this.orderService.createOrder(req.user.id, dto);
  }

  // @Get('orders')
  // @ApiOperation({ summary: 'Get user orders' })
  // async getUserOrders(@Request() req) {
  //   return this.orderService.getUserOrders(req.user.id);
  // }

//   @Get('orders')
// @ApiOperation({ summary: 'Get user orders with filters and pagination' })
// @ApiBearerAuth()
// @UseGuards(JwtAuthGuard)
// async getUserOrders(
//   @Request() req,
//   @Query('status') status?: OrderStatus,
//   @Query('paymentStatus') paymentStatus?: PaymentStatus,
//   @Query('page') page?: number,
//   @Query('limit') limit?: number,
// ) {
//   return this.orderService.getUserOrders(req.user.id, {
//     status,
//     paymentStatus,
//     page,
//     limit,
//   });
// }

@Get('orders')
@ApiOperation({
  summary: 'Get user orders with optional filters and pagination',
})
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
async getUserOrders(
  @Request() req,
  @Query() filters: GetUserOrdersDto,
) {
  return this.orderService.getUserOrders(
    req.user.id,
    filters,
  );
}

  @Get('orders/:orderId')
  @ApiOperation({ summary: 'Get order details' })
  async getOrderDetails(@Request() req, @Param('orderId') orderId: string) {
    return this.orderService.getOrderDetails(orderId, req.user.id);
  }

  
  @Get('orders/:orderId/tracking')
  @ApiOperation({
    summary: 'Get tracking data for an order',
    description: 'Retrieve tracking information for a specific order.',
  })
  @ApiParam({
    name: 'orderId',
    type: String,
    description: 'Order ID',
    example: 'clx123abc456',
  })
  @ApiOkResponse({
    description: 'Tracking data retrieved successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Order not found',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - User is not a vendor',
  })
  @ApiResponse({
    status: 500,
    description: 'Internal server error',
  })
  async getTrackingDataWithOrderId(@Param('orderId') orderId: string) {
    return this.orderService.getTrackingDataWithOrderId(orderId);
  }


  @Post('orders/:orderId/cancel')
  @ApiOperation({ summary: 'Cancel order' })
  async cancelOrder(@Request() req, @Param('orderId') orderId: string) {
    return this.orderService.cancelOrder(orderId, req.user.id);
  }

  // ==================== PAYMENT ====================

  @Post('payment/initialize')
  @ApiOperation({ summary: 'Initialize Monnify payment' })
  async initializePayment(@Request() req, @Body() dto: InitializePaymentDto) {
    return this.monnifyService.initializePayment(req.user.id, dto);
  }

  @Post('payment/verify/:reference')
  @ApiOperation({ summary: 'Verify payment' })
  async verifyPayment(@Param('reference') reference: string) {
    return this.monnifyService.verifyPaymentAndUpdate(reference);
  }


    ////HOME FEED///
  @Public()
  @Get('home-feed')
  @ApiOperation({ summary: 'Get home feed data for customer' })
  async getHomeFeed(@Request() req, @Query() dto: GetHomeFeedDto) {
    return this.storeDiscoveryService.getHomeFeed(req.user?.id, dto);
  }
}

type PaginatedStoreResponse = {
  data: StoreResponseDto[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };




};
