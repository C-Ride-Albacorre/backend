import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../shared/services/prisma.service';
import Helper from '../../shared/utils/helpers';
import { StoreStatus } from '../../shared/enums';
import { GetHomeFeedDto } from './dto/get-home-feed.dto';
import { Prisma } from '@prisma/client';
import { NearbyStoresDto, StoreListDto } from './dto/store-discovery.dto';


// export interface HomeFeedResponse {
//   success: true;
//   data: {
//     nearby:         StoreCard[];
//     food:           FoodCard[];        // "Featured Food"
//     popular:        StoreCard[];
//     recentlyVisited: StoreCard[];
//     favourites:     StoreCard[];
//     moreForYou:     StoreCard[];
//   };
//   meta: {
//     locationProvided: boolean;
//     personalised: boolean;
//     generatedAt: string;
//     errors?: string[];                 // per-section soft-failures
//   };
// }

/** Shared compact card projection for store carousels */
const STORE_CARD_SELECT = {
  id: true,
  storeName: true,
  storeLogo: true,
  storeAddress: true,
  averageRating: true,
  totalReviews: true,
  deliveryFee: true,
  preparationTime: true,
  latitude: true,
  longitude: true,
  category: { select: { id: true, name: true } },
  metadata: true,                 // badges like "Popular"
} satisfies Prisma.StoreSelect;

const STORE_LIST_SELECT = STORE_CARD_SELECT;




@Injectable()
export class StoreDiscoveryService {
  private readonly logger = new Logger(StoreDiscoveryService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get stores with filters, search and sort
   */
  async getStores(params: {
    storeId?: string;
    categoryId?: string;
    subcategoryId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      storeId,
      categoryId,
      subcategoryId,
      lat,
      lng,
      radiusKm,
      search,
      page,
      limit,
    } = params;

    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const safeRadiusKm = radiusKm !== undefined ? Number(radiusKm) : null;

    const skip = (safePage - 1) * safeLimit;

    // ✅ Only use location if provided
    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = {
        lat: Number(lat),
        lng: Number(lng),
      };
    }

    // ✅ Base WHERE
    const where: any = {
      status: 'ACTIVE',
    };

    // ✅ Optional store filter
    if (storeId) {
      where.id = storeId;
    }

    // ✅ Optional category
    if (categoryId) {
      where.categoryId = categoryId;
    }

    const cleanSearch = search?.trim();

    // ✅ Search filter
    if (cleanSearch) {
      where.OR = [
        { storeName: { startsWith: cleanSearch, mode: 'insensitive' } },
        { storeName: { contains: cleanSearch, mode: 'insensitive' } },
        { storeAddress: { contains: cleanSearch, mode: 'insensitive' } },
        { storeDescription: { contains: cleanSearch, mode: 'insensitive' } },

        // ✅ Search products inside the store
        {
          products: {
            some: {
              productStatus: 'ACTIVE',
              OR: [
                {
                  productName: {
                    contains: cleanSearch,
                    mode: 'insensitive',
                  },
                },
                {
                  description: {
                    contains: cleanSearch,
                    mode: 'insensitive',
                  },
                },
                {
                  subcategory: {
                    name: {
                      contains: cleanSearch,
                      mode: 'insensitive',
                    },
                  },
                },
              ],
            },
          },
        },
      ];
    }

    // ✅ Subcategory filter
    if (subcategoryId) {
      where.products = {
        some: {
          ...(where.products?.some || {}),
          subcategoryId,
          productStatus: 'ACTIVE',
        },
      };
    }

    // ✅ Fetch stores
    const stores = await this.prisma.store.findMany({
      where,
      skip,
      take: safeLimit,
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: {
            productStatus: 'ACTIVE',

            // ✅ Filter products by search inside selected store
            ...(cleanSearch
              ? {
                  OR: [
                    {
                      productName: {
                        contains: cleanSearch,
                        mode: 'insensitive',
                      },
                    },
                    {
                      description: {
                        contains: cleanSearch,
                        mode: 'insensitive',
                      },
                    },
                    {
                      subcategory: {
                        name: {
                          contains: cleanSearch,
                          mode: 'insensitive',
                        },
                      },
                    },
                  ],
                }
              : {}),
          },
          include: {
            productImages: {
              take: 1,
              where: { isPrimary: true },
            },
            subcategory: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    const total = await this.prisma.store.count({ where });

    // ✅ Map results
    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);

        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        categoryId: store.categoryId,
        storeCategory: store.category?.name,
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance: userLocation ? distance : null,
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],
        products: store.products,
      };
    });

    // ✅ Radius filter
    if (userLocation && safeRadiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= safeRadiusKm,
      );
    }

    // ✅ Sort by distance
    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    }

    return {
      data: results,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async getStoresWithoutStoreId(params: {
    categoryId?: string;
    subcategoryId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      categoryId,
      subcategoryId,
      lat,
      lng,
      radiusKm,
      search,
      page,
      limit,
    } = params;

    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const safeRadiusKm = radiusKm !== undefined ? Number(radiusKm) : null;

    const skip = (safePage - 1) * safeLimit;

    // ✅ Only use location if provided
    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = {
        lat: Number(lat),
        lng: Number(lng),
      };
    }

    // ✅ Base WHERE
    const where: any = {
      status: 'ACTIVE',
    };

    // ✅ Optional category
    if (categoryId) {
      where.categoryId = categoryId;
    }

    const cleanSearch = search?.trim();

    // ✅ Search filter
    if (cleanSearch) {
      where.OR = [
        { storeName: { startsWith: cleanSearch, mode: 'insensitive' } },
        { storeName: { contains: cleanSearch, mode: 'insensitive' } },
        { storeAddress: { contains: cleanSearch, mode: 'insensitive' } },
        { storeDescription: { contains: cleanSearch, mode: 'insensitive' } },
        {
          products: {
            some: {
              productStatus: 'ACTIVE',
              OR: [
                { productName: { contains: cleanSearch, mode: 'insensitive' } },
                { description: { contains: cleanSearch, mode: 'insensitive' } },
                {
                  subcategory: {
                    name: {
                      contains: cleanSearch,
                      mode: 'insensitive',
                    },
                  },
                },
              ],
            },
          },
        },
      ];
    }

    // ✅ Subcategory filter (merge safely)
    if (subcategoryId) {
      where.products = {
        some: {
          ...(where.products?.some || {}),
          subcategoryId,
          productStatus: 'ACTIVE',
        },
      };
    }

    // ✅ Fetch stores
    const stores = await this.prisma.store.findMany({
      where,
      skip,
      take: safeLimit,
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: { productStatus: 'ACTIVE' },
          include: {
            productImages: {
              take: 1,
              where: { isPrimary: true },
            },
            subcategory: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    const total = await this.prisma.store.count({ where });

    // ✅ Map results
    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);

        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        categoryId: store.categoryId,
        storeCategory: store.category?.name,
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance: userLocation ? distance : null,
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],
        products: store.products,
      };
    });

    // ✅ Radius filter
    if (userLocation && safeRadiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= safeRadiusKm,
      );
    }

    // ✅ Sort by distance
    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    }

    return {
      data: results,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  /**
   * Get stores by category
   */
  async getStoresWithCategory(params: {
    categoryId: string;
    subcategoryId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      categoryId,
      subcategoryId,
      lat,
      lng,
      radiusKm,
      search,
      page,
      limit,
    } = params;

    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const safeRadiusKm = radiusKm !== undefined ? Number(radiusKm) : null;

    const skip = (safePage - 1) * safeLimit;

    // ✅ Only use location if user explicitly provides it
    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = {
        lat: Number(lat),
        lng: Number(lng),
      };
    }

    const where: any = {
      categoryId,
      status: 'ACTIVE',
      // latitude: { not: null },
      // longitude: { not: null },
    };

    const cleanSearch = search?.trim();

    if (cleanSearch) {
      where.OR = [
        { storeName: { startsWith: cleanSearch, mode: 'insensitive' } },
        { storeName: { contains: cleanSearch, mode: 'insensitive' } },
        { storeAddress: { contains: cleanSearch, mode: 'insensitive' } },
        { storeDescription: { contains: cleanSearch, mode: 'insensitive' } },
        {
          products: {
            some: {
              productStatus: 'ACTIVE',
              OR: [
                { productName: { contains: cleanSearch, mode: 'insensitive' } },
                { description: { contains: cleanSearch, mode: 'insensitive' } },
                {
                  subcategory: {
                    name: { contains: cleanSearch, mode: 'insensitive' },
                  },
                },
              ],
            },
          },
        },
      ];
    }

    if (subcategoryId) {
      where.products = {
        some: {
          subcategoryId,
          productStatus: 'ACTIVE',
        },
      };
    }

    const stores = await this.prisma.store.findMany({
      where,
      skip,
      take: safeLimit,
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: { productStatus: 'ACTIVE' },
          include: {
            productImages: {
              take: 1,
              where: { isPrimary: true },
            },
            subcategory: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    const total = await this.prisma.store.count({ where });

    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);

        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        categoryId: store.categoryId,
        storeCategory: store.category?.name,
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance: userLocation ? distance : null,
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],

        products: store.products,
      };
    });

    // ✅ Only apply radius filter if location exists
    if (userLocation && safeRadiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= safeRadiusKm,
      );
    }

    // ✅ Only sort if location exists
    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    }

    return {
      data: results,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async getStoresWithAuth(params: {
    categoryId: string;
    subcategoryId?: string;
    customerId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      categoryId,
      subcategoryId,
      customerId,
      lat,
      lng,
      radiusKm,
      search,
      page,
      limit,
    } = params;

    // ✅ Normalize inputs
    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const safeRadiusKm = radiusKm !== undefined ? Number(radiusKm) : null;

    const skip = (safePage - 1) * safeLimit;

    // ✅ Resolve user location
    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = { lat: Number(lat), lng: Number(lng) };
    } else if (customerId) {
      const savedLocation = await this.prisma.customerLocation.findFirst({
        where: { userId: customerId, isDefault: true },
        select: { latitude: true, longitude: true },
      });

      if (savedLocation?.latitude && savedLocation?.longitude) {
        userLocation = {
          lat: Number(savedLocation.latitude),
          lng: Number(savedLocation.longitude),
        };
      }
    }

    // ✅ Base WHERE clause
    const where: any = {
      categoryId: categoryId,
      status: 'ACTIVE',
      latitude: { not: null },
      longitude: { not: null },
    };

    const cleanSearch = search?.trim();

    if (cleanSearch && cleanSearch.length > 0) {
      where.OR = [
        // Store name (startsWith OR contains)
        { storeName: { startsWith: cleanSearch, mode: 'insensitive' } },
        { storeName: { contains: cleanSearch, mode: 'insensitive' } },

        // Store fields
        { storeAddress: { contains: cleanSearch, mode: 'insensitive' } },
        { storeDescription: { contains: cleanSearch, mode: 'insensitive' } },

        // Product search
        {
          products: {
            some: {
              productStatus: 'ACTIVE',
              OR: [
                {
                  productName: { startsWith: cleanSearch, mode: 'insensitive' },
                },
                { productName: { contains: cleanSearch, mode: 'insensitive' } },
                { description: { contains: cleanSearch, mode: 'insensitive' } },
                {
                  subcategory: {
                    name: { contains: cleanSearch, mode: 'insensitive' },
                  },
                },
              ],
            },
          },
        },
      ];
    }

    // ✅ Subcategory filter (via products)
    if (subcategoryId) {
      where.products = {
        some: {
          subcategoryId: subcategoryId,
          productStatus: 'ACTIVE',
        },
      };
    }

    // ✅ Fetch from DB (with pagination)
    const stores = await this.prisma.store.findMany({
      where,
      skip,
      take: safeLimit,
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: { productStatus: 'ACTIVE' },
          include: {
            productImages: {
              take: 1,
              where: { isPrimary: true },
            },
            subcategory: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc', // fallback ordering
      },
    });

    // ✅ Count total (for pagination meta)
    const total = await this.prisma.store.count({ where });

    // ✅ Map + distance
    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);

        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        categoryId: store.categoryId, // required by StoreResponseDto
        storeCategory: store.category?.name, // ✅ FIXED
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance,

        // ✅ derive subcategories from products
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],

        products: store.products,
      };
    });

    // ✅ Radius filter (after fetch)
    if (userLocation && safeRadiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= safeRadiusKm,
      );
    }

    // ✅ Sort by distance if available
    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    }

    return {
      data: results,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async getNearbyStores(params: {
    customerId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    search?: string;
  }) {
    const { customerId, lat, lng, radiusKm, search } = params;

    // ✅ Resolve user location
    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = { lat: Number(lat), lng: Number(lng) };
    } else if (customerId) {
      const savedLocation = await this.prisma.customerLocation.findFirst({
        where: { userId: customerId, isDefault: true },
        select: { latitude: true, longitude: true },
      });

      if (savedLocation?.latitude && savedLocation?.longitude) {
        userLocation = {
          lat: Number(savedLocation.latitude),
          lng: Number(savedLocation.longitude),
        };
      }
    }

    // ✅ Base WHERE clause: only active stores with coordinates
    const where: any = {
      status: StoreStatus.ACTIVE,
      // latitude: { not: null },
      // longitude: { not: null },
    };

    // ✅ Optional search filter
    const cleanSearch = search?.trim();
    if (cleanSearch) {
      where.OR = [
        { storeName: { contains: cleanSearch, mode: 'insensitive' } },
        { storeAddress: { contains: cleanSearch, mode: 'insensitive' } },
        { storeDescription: { contains: cleanSearch, mode: 'insensitive' } },
        {
          products: {
            some: {
              productStatus: 'ACTIVE',
              OR: [
                { productName: { contains: cleanSearch, mode: 'insensitive' } },
                { description: { contains: cleanSearch, mode: 'insensitive' } },
              ],
            },
          },
        },
      ];
    }

    // ✅ Fetch all matching stores
    const stores = await this.prisma.store.findMany({
      where,
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: { productStatus: 'ACTIVE' },
          include: {
            productImages: { take: 1, where: { isPrimary: true } },
            subcategory: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // ✅ Map + distance calculation
    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);
        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        storeCategory: store.category?.name || null,
        categoryId: store.categoryId, // required by StoreResponseDto
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance,
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],
        products: store.products,
      };
    });

    // ✅ Radius filter if provided
    if (userLocation && radiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= radiusKm,
      );
    }

    // ✅ Sort by distance if available
    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    }

    // ✅ Return with meta, same as getStores
    const total = results.length;

    return {
      data: results,
      meta: {
        total,
        page: 1,
        limit: total,
        totalPages: 1,
      },
    };
  }

  async getStoresBySubcategory(params: {
    categoryId: string;
    subcategoryId: string;
    customerId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    page?: number;
    limit?: number;
    search?: string;
  }) {
    const {
      categoryId,
      subcategoryId,
      customerId,
      lat,
      lng,
      radiusKm,
      page,
      limit,
      search,
    } = params;

    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const safeRadiusKm = radiusKm !== undefined ? Number(radiusKm) : null;
    const skip = (safePage - 1) * safeLimit;

    // ✅ Resolve user location
    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = { lat: Number(lat), lng: Number(lng) };
    } else if (customerId) {
      const savedLocation = await this.prisma.customerLocation.findFirst({
        where: { userId: customerId, isDefault: true },
        select: { latitude: true, longitude: true },
      });

      if (savedLocation?.latitude && savedLocation?.longitude) {
        userLocation = {
          lat: Number(savedLocation.latitude),
          lng: Number(savedLocation.longitude),
        };
      }
    }

    // ✅ WHERE
    const where: any = {
      categoryId,
      status: 'ACTIVE',
      latitude: { not: null },
      longitude: { not: null },
      products: {
        some: {
          subcategoryId,
          productStatus: 'ACTIVE',
        },
      },
    };

    // ✅ Search in DB
    if (search && search.trim()) {
      where.OR = [
        { storeName: { contains: search, mode: 'insensitive' } },
        { storeAddress: { contains: search, mode: 'insensitive' } },
        {
          products: {
            some: {
              productName: { contains: search, mode: 'insensitive' },
            },
          },
        },
      ];
    }

    const stores = await this.prisma.store.findMany({
      where,
      skip,
      take: safeLimit,
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: { productStatus: 'ACTIVE' },
          include: {
            subcategory: true,
            productImages: {
              take: 1,
              where: { isPrimary: true },
            },
          },
        },
      },
    });

    const total = await this.prisma.store.count({ where });

    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);

        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        storeCategory: store.category?.name,
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance,
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],
        products: store.products,
      };
    });

    if (userLocation && safeRadiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= safeRadiusKm,
      );
    }

    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    }

    return {
      data: results,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async getStoresByCategory(params: {
    categoryId: string;
    customerId?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    page?: number;
    limit?: number;
  }) {
    const { categoryId, customerId, lat, lng, radiusKm, page, limit } = params;

    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const safeRadiusKm = radiusKm !== undefined ? Number(radiusKm) : null;
    const skip = (safePage - 1) * safeLimit;

    let userLocation: { lat: number; lng: number } | null = null;

    if (lat != null && lng != null) {
      userLocation = { lat: Number(lat), lng: Number(lng) };
    } else if (customerId) {
      const savedLocation = await this.prisma.customerLocation.findFirst({
        where: { userId: customerId, isDefault: true },
        select: { latitude: true, longitude: true },
      });

      if (savedLocation?.latitude && savedLocation?.longitude) {
        userLocation = {
          lat: Number(savedLocation.latitude),
          lng: Number(savedLocation.longitude),
        };
      }
    }

    const stores = await this.prisma.store.findMany({
      where: {
        categoryId,
        status: 'ACTIVE',
        latitude: { not: null },
        longitude: { not: null },
      },
      include: {
        category: true,
        operatingHours: true,
        products: {
          take: 4,
          where: { productStatus: 'ACTIVE' },
          include: {
            subcategory: true,
            productImages: {
              take: 1,
              where: { isPrimary: true },
            },
          },
        },
      },
    });

    let results = stores.map((store) => {
      let distance: number | null = null;

      if (userLocation) {
        const storeLat = Number(store.latitude);
        const storeLng = Number(store.longitude);

        if (!isNaN(storeLat) && !isNaN(storeLng)) {
          distance = Helper.calculateHaversineDistance(userLocation, {
            lat: storeLat,
            lng: storeLng,
          });
        }
      }

      return {
        id: store.id,
        storeName: store.storeName,
        storeCategory: store.category?.name,
        categoryId: store.categoryId, 
        storeDescription: store.storeDescription,
        storeAddress: store.storeAddress,
        phoneNumber: store.phoneNumber,
        dailyOrderLimit: store.dailyOrderLimit,
        preparationTime: store.preparationTime,
        storeLogo: store.storeLogo,
        isOpen: Helper.isStoreOpen(store.operatingHours),
        distance,
        subcategories: [
          ...new Set(
            store.products.map((p) => p.subcategory?.name).filter(Boolean),
          ),
        ],
      };
    });

    if (userLocation && safeRadiusKm != null) {
      results = results.filter(
        (s) => s.distance != null && s.distance <= safeRadiusKm,
      );
    }

    if (userLocation) {
      results.sort(
        (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity),
      );
    } else {
      results.sort((a, b) => a.storeName.localeCompare(b.storeName));
    }

    const paginatedResults = results.slice(skip, skip + safeLimit);

    return {
      data: paginatedResults,
      meta: {
        total: results.length,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(results.length / safeLimit),
      },
    };
  }

  /**
   * Get subcategories by category
   */
  async getSubcategoriesByCategory(categoryId: string) {
    return this.prisma.subcategory.findMany({
      where: {
        categoryId,
        isActive: true,
      },
      orderBy: { displayOrder: 'asc' },
    });
  }

  /**
   * Get subcategories with store counts
   */
  async getSubcategoriesWithStoreCount(categoryId: string) {
    // Get all subcategories
    const subcategories = await this.prisma.subcategory.findMany({
      where: {
        categoryId,
        isActive: true,
      },
      orderBy: { displayOrder: 'asc' },
    });

    // Count stores per subcategory
    const results = await Promise.all(
      subcategories.map(async (sub) => {
        const storeCount = await this.prisma.store.count({
          where: {
            status: 'ACTIVE',
            products: {
              some: {
                subcategoryId: sub.id,
                productStatus: 'ACTIVE',
              },
            },
          },
        });

        return {
          id: sub.id,
          name: sub.name,
          description: sub.description,
          storeCount,
        };
      }),
    );

    return results;
  }

  /**
   * Get store details with products
   */
  async getStoreWithProducts(storeId: string) {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      include: {
        category: true,
        operatingHours: true,
        products: {
          where: { productStatus: 'ACTIVE' },
          include: {
            subcategory: true,
            productImages: {
              orderBy: { displayOrder: 'asc' },
            },
            variants: {
              where: { stockStatus: { not: 'OUT_OF_STOCK' } },
            },
            addons: {
              where: { isAvailable: true },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!store) {
      throw new NotFoundException('Store not found');
    }

    return {
      id: store.id,
      storeName: store.storeName,
      storeDescription: store.storeDescription,
      storeAddress: store.storeAddress,
      phoneNumber: store.phoneNumber,
      email: store.email,

      storeLogo: store.storeLogo ?? null,

      dailyOrderLimit: store.dailyOrderLimit,
      preparationTime: store.preparationTime,
      deliveryFee: store.deliveryFee,
      status: store.status,

      category: store.category,
      operatingHours: store.operatingHours,
      
      products: store.products,

      createdAt: store.createdAt,
      updatedAt: store.updatedAt,
    };
  }


  /**
   * Get product details
   */
  async getProductDetails(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        productImages: {
          orderBy: { displayOrder: 'asc' },
        },
        variants: {
          where: { stockStatus: { not: 'OUT_OF_STOCK' } },
        },
        addons: {
          where: { isAvailable: true },
        },
        store: {
          select: {
            id: true,
            storeName: true,
            dailyOrderLimit: true,
            preparationTime: true,
          },
        },
      },
    });

    if (!product || product.productStatus !== 'ACTIVE') {
      throw new NotFoundException('Product not available');
    }

    return product;
  }

  ////////////NEW////////////////
  /* ================================================================ */
  /* MAIN AGGREGATOR                                                  */
  /* ================================================================ */
  async getHomeFeed(userId: string, dto: GetHomeFeedDto) {
    const limit = dto.sectionLimit ?? 6;
    const errors: string[] = [];

    // Fire ALL section queries in parallel. Any section that throws
    // is caught individually so one failure doesn't break the screen.
    const safe = async <T>(name: string, fn: () => Promise<T>, fallback: T) => {
      try {
        return await fn();
      } catch (e) {
        this.logger.error(`[home-feed] ${name} failed`, e);
        errors.push(name);
        return fallback;
      }
    };

    const [nearby, featured, popular, recentlyVisited, favourites, moreForYou] =
      await Promise.all([
        dto.latitude != null && dto.longitude != null
          ? safe('nearby', () =>
              this.getNearbyStoresWithGIS(userId, {
                latitude: dto.latitude!,
                longitude: dto.longitude!,
                radiusKm: 15,
                page: 1,
                limit,
              }).then(r => r.data),
            [])
          : Promise.resolve([]),

        safe('featured', () => this.getFeaturedFood(limit), []),
        safe('popular', () =>
          this.getPopularStores({ page: 1, limit }).then(r => r.data), []),
        safe('recentlyVisited', () =>
          this.getRecentlyVisitedStores(userId, { page: 1, limit }).then(r => r.data), []),
        safe('favourites', () =>
          this.getFavouriteStores(userId, { page: 1, limit }).then(r => r.data), []),
        safe('moreForYou', () =>
          this.getMoreForYou(userId, { page: 1, limit }).then(r => r.data), []),
      ]);

    return {
      success: true,
      data: { nearby, featured, popular, recentlyVisited, favourites, moreForYou },
      meta: {
        locationProvided: dto.latitude != null && dto.longitude != null,
        personalised: moreForYou.length > 0,
        generatedAt: new Date().toISOString(),
        ...(errors.length ? { errors } : {}),
      },
    };
  }

  /* ================================================================ */
  /* NEW SECTION: "FEATURED FOOD" (popular dishes, not stores)        */
  /* ================================================================ */
  private async getFeaturedFood(limit: number) {
    const products = await this.prisma.product.findMany({
      where: {
        productStatus: 'ACTIVE',
        stockStatus: { in: ['IN_STOCK', 'LOW_STOCK'] },
        store: { status: StoreStatus.ACTIVE },
      },
      take: limit,
      orderBy: [
        { store: { popularityScore: 'desc' } },
        { createdAt: 'desc' },
      ],
      //select: FOOD_CARD_SELECT,
      include: {
        productImages: {
          where: { isPrimary: true },
          take: 1,
          select: { imageUrl: true },
        },
        store: { select: { id: true, storeName: true, storeLogo: true } },
      },
    });

    return products.map((p) => ({
      id: p.id,
      name: p.productName,
      price: p.basePrice,
      image: p.productImages[0]?.imageUrl ?? null,
      store: p.store,
    }));
  }

  
  /* ------------------------------------------------------------------ */
  /* 1. NEAREST TO YOU                                                   */
  /* ------------------------------------------------------------------ */
  async getNearbyStoresWithGIS(userId: string, dto: NearbyStoresDto) {
    const { latitude, longitude, radiusKm = 10, page = 1, limit = 10 } = dto;
    const skip = (page - 1) * limit;

    // Haversine in SQL — fine for <50k rows. For scale, use PostGIS ST_DWithin.
    const stores = await this.prisma.$queryRaw<
      Array<{ id: string; distance_km: number }>
    >(Prisma.sql`
      SELECT id,
        (6371 * ACOS(
          LEAST(1.0,
            COS(RADIANS(${latitude})) * COS(RADIANS(latitude)) *
            COS(RADIANS(longitude) - RADIANS(${longitude})) +
            SIN(RADIANS(${latitude})) * SIN(RADIANS(latitude))
          )
        )) AS distance_km
      FROM "Store"
      WHERE status = 'ACTIVE'
        AND latitude IS NOT NULL
        AND longitude IS NOT NULL
        AND (6371 * ACOS(
          LEAST(1.0,
            COS(RADIANS(${latitude})) * COS(RADIANS(latitude)) *
            COS(RADIANS(longitude) - RADIANS(${longitude})) +
            SIN(RADIANS(${latitude})) * SIN(RADIANS(latitude))
          )
        )) <= ${radiusKm}
      ORDER BY distance_km ASC
      LIMIT ${limit} OFFSET ${skip};
    `);

    if (!stores.length) {
      return { success: true, data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    const distanceMap = new Map(stores.map((s) => [s.id, s.distance_km]));
    const ids = stores.map((s) => s.id);

    const full = await this.prisma.store.findMany({
      where: { id: { in: ids } },
      select: STORE_LIST_SELECT,
    });

    // preserve distance sort order
    const ordered = ids
      .map((id) => {
        const s = full.find((f) => f.id === id);
        return s ? { ...s, distanceKm: Number(distanceMap.get(id)!.toFixed(2)) } : null;
      })
      .filter(Boolean);

    return {
      success: true,
      data: ordered,
      meta: { page, limit, radiusKm },
    };
  }

  /* ------------------------------------------------------------------ */
  /* 2. POPULAR STORES                                                   */
  /* ------------------------------------------------------------------ */
  async getPopularStores(dto: StoreListDto) {
    const { page = 1, limit = 10 } = dto;
    const skip = (page - 1) * limit;

    const where: Prisma.StoreWhereInput = { status: StoreStatus.ACTIVE };

    const [stores, total] = await Promise.all([
      this.prisma.store.findMany({
        where,
        skip,
        take: limit,
        orderBy: [
          { popularityScore: 'desc' },
          { totalOrders: 'desc' },
          { averageRating: 'desc' },
        ],
        select: STORE_LIST_SELECT,
      }),
      this.prisma.store.count({ where }),
    ]);

    return {
      success: true,
      data: stores,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /* ------------------------------------------------------------------ */
  /* 3. RECENTLY VISITED                                                 */
  /* ------------------------------------------------------------------ */
  async getRecentlyVisitedStores(userId: string, dto: StoreListDto) {
    const { page = 1, limit = 10 } = dto;
    const skip = (page - 1) * limit;

    // Group by storeId, take latest visit per store
    const visits = await this.prisma.storeVisit.groupBy({
      by: ['storeId'],
      where: { userId },
      _max: { visitedAt: true },
      orderBy: { _max: { visitedAt: 'desc' } },
      skip,
      take: limit,
    });

    const ids = visits.map((v) => v.storeId);
    if (!ids.length) {
      return { success: true, data: [], meta: { page, limit } };
    }

    const stores = await this.prisma.store.findMany({
      where: { id: { in: ids }, status: StoreStatus.ACTIVE },
      select: STORE_LIST_SELECT,
    });

    const lastVisit = new Map(visits.map((v) => [v.storeId, v._max.visitedAt]));
    const data = ids
      .map((id) => {
        const s = stores.find((st) => st.id === id);
        return s ? { ...s, lastVisitedAt: lastVisit.get(id) } : null;
      })
      .filter(Boolean);

    return { success: true, data, meta: { page, limit } };
  }

  /** Call from wherever you track a store click/profile view */
  async recordVisit(userId: string, storeId: string) {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { id: true },
    });
    if (!store) throw new NotFoundException('Store not found');

    await this.prisma.storeVisit.create({ data: { userId, storeId } });
    return { success: true };
  }

  /* ------------------------------------------------------------------ */
  /* 4. FAVOURITE STORES                                                 */
  /* ------------------------------------------------------------------ */
  async getFavouriteStores(userId: string, dto: StoreListDto) {
    const { page = 1, limit = 10 } = dto;
    const skip = (page - 1) * limit;

    const [favourites, total] = await Promise.all([
      this.prisma.favouriteStore.findMany({
        where: { userId, store: { status: StoreStatus.ACTIVE } },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          createdAt: true,
          store: { select: STORE_LIST_SELECT },
        },
      }),
      this.prisma.favouriteStore.count({
        where: { userId, store: { status: StoreStatus.ACTIVE } },
      }),
    ]);

    const data = favourites.map((f) => ({
      ...f.store,
      favouritedAt: f.createdAt,
    }));

    return {
      success: true,
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async toggleFavourite(userId: string, storeId: string) {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { id: true },
    });
    if (!store) throw new NotFoundException('Store not found');

    const existing = await this.prisma.favouriteStore.findUnique({
      where: { userId_storeId: { userId, storeId } },
    });

    if (existing) {
      await this.prisma.favouriteStore.delete({
        where: { userId_storeId: { userId, storeId } },
      });
      return { success: true, favourited: false };
    }

    await this.prisma.favouriteStore.create({ data: { userId, storeId } });
    return { success: true, favourited: true };
  }

  /* ------------------------------------------------------------------ */
  /* 5. MORE FOR YOU (personalised)                                      */
  /* ------------------------------------------------------------------ */
  async getMoreForYou(userId: string, dto: StoreListDto) {
    const { page = 1, limit = 10 } = dto;
    const skip = (page - 1) * limit;

    // Gather signal: categories from past orders + favourites
    const [orderCategories, favIds] = await Promise.all([
      this.prisma.order.findMany({
        where: { userId },
        take: 200,
        orderBy: { createdAt: 'desc' },
        select: { store: { select: { categoryId: true } } },
      }),
      this.prisma.favouriteStore.findMany({
        where: { userId },
        select: { storeId: true },
      }),
    ]);

    const categoryCounts = orderCategories.reduce<Record<string, number>>(
      (acc, o) => {
        const cat = o.store?.categoryId;
        if (cat) acc[cat] = (acc[cat] ?? 0) + 1;
        return acc;
      },
      {},
    );
    const topCategories = Object.entries(categoryCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id]) => id);

    const excludeIds = favIds.map((f) => f.storeId);

    // Prefer top categories; fall back to popular if no history
    const where: Prisma.StoreWhereInput = {
      status: StoreStatus.ACTIVE,
      id: excludeIds.length ? { notIn: excludeIds } : undefined,
      ...(topCategories.length ? { categoryId: { in: topCategories } } : {}),
    };

    let stores = await this.prisma.store.findMany({
      where,
      skip,
      take: limit,
      orderBy: [
        { popularityScore: 'desc' },
        { averageRating: 'desc' },
        { totalOrders: 'desc' },
      ],
      select: STORE_LIST_SELECT,
    });

    // Cold start / thin results → backfill with popular
    if (stores.length < limit) {
      const fill = await this.prisma.store.findMany({
        where: {
          status: StoreStatus.ACTIVE,
          id: { notIn: [...excludeIds, ...stores.map((s) => s.id)] },
        },
        take: limit - stores.length,
        orderBy: [{ popularityScore: 'desc' }, { averageRating: 'desc' }],
        select: STORE_LIST_SELECT,
      });
      stores = [...stores, ...fill];
    }

    return {
      success: true,
      data: stores,
      meta: {
        page,
        limit,
        personalised: topCategories.length > 0,
      },
    };
  }

}
