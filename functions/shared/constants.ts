/**
 * UrbantIA — Constants
 *
 * Table name read from environment variable at runtime.
 * PK/SK patterns for the single-table design.
 */

// Environment variables set by Terraform
export const TABLE_NAME = process.env.TABLE_NAME!;
export const BUCKET_NAME = process.env.BUCKET_NAME!;
export const AWS_REGION_NAME = process.env.AWS_REGION || "us-east-1";

// ─── PK/SK Prefixes ─────────────────────────────────────────────────────

export const PK = {
  building: (id: string) => `BLDG#${id}`,
  /** Shared pickup slip (public token → package): PKGSHARE#<token> / META */
  packageShare: (token: string) => `PKGSHARE#${token}`,
} as const;

export const SK = {
  meta: "META",
  tower: (id: string) => `TWR#${id}`,
  unit: (id: string) => `UNIT#${id}`,
  resident: (id: string) => `RES#${id}`,
  package: (id: string) => `PKG#${id}`,
  amenity: (id: string) => `AMEN#${id}`,
  reservation: (id: string) => `RESV#${id}`,
  visit: (id: string) => `VISIT#${id}`,
  visitPass: (id: string) => `PASS#${id}`,
  receipt: (id: string) => `RCPT#${id}`,
  /** Household member of a resident (lives in the unit): BLDG#<b> / MEMBER#<id> */
  member: (id: string) => `MEMBER#${id}`,
  receiptPrefix: "RCPT#",
  announcement: (id: string) => `ANNC#${id}`,
  report: (id: string) => `RPT#${id}`,
  document: (id: string) => `DOC#${id}`,
  /** Slot capacity counter: SLOT#<amenityId>#<date>#<startTime> */
  slot: (amenityId: string, date: string, startTime: string) =>
    `SLOT#${amenityId}#${date}#${startTime}`,
  slotPrefix: (amenityId: string, date: string) => `SLOT#${amenityId}#${date}#`,
  // Finance
  financeConfig: "FINANCE_CONFIG",
  charge: (id: string) => `CHG#${id}`,
  chargePrefix: "CHG#",
  payment: (id: string) => `PAY#${id}`,
  paymentPrefix: "PAY#",
  balance: (unitId: string) => `BAL#${unitId}`,
  balancePrefix: "BAL#",
  // Operations
  serviceSchedule: (id: string) => `SCHED#${id}`,
  serviceSchedulePrefix: "SCHED#",
  shift: (id: string) => `SHIFT#${id}`,
  shiftPrefix: "SHIFT#",
  maintenance: (id: string) => `MAINT#${id}`,
  maintenancePrefix: "MAINT#",
} as const;

// ─── GSI Key Builders ────────────────────────────────────────────────────

export const GSI1 = {
  /** Resident's packages: gsi1pk = RES#<id>, gsi1sk = PKG#<createdAt> */
  residentPackage: (residentId: string, createdAt: string) => ({
    gsi1pk: `RES#${residentId}`,
    gsi1sk: `PKG#${createdAt}`,
  }),
  /** Resident profile: gsi1pk = RES#<id>, gsi1sk = PROFILE */
  residentProfile: (residentId: string) => ({
    gsi1pk: `RES#${residentId}`,
    gsi1sk: "PROFILE",
  }),
  /** Unit by tower: gsi1pk = TWR#<towerId>, gsi1sk = UNIT#<unitId> */
  unitByTower: (towerId: string, unitId: string) => ({
    gsi1pk: `TWR#${towerId}`,
    gsi1sk: `UNIT#${unitId}`,
  }),
  /** Resident's reservations: gsi1pk = RES#<id>, gsi1sk = RESV#<date>#<startTime> */
  reservationByResident: (residentId: string, date: string, startTime: string) => ({
    gsi1pk: `RES#${residentId}`,
    gsi1sk: `RESV#${date}#${startTime}`,
  }),
  /** Resident's reports: gsi1pk = RES#<id>, gsi1sk = RPT#<createdAt> */
  reportByResident: (residentId: string, createdAt: string) => ({
    gsi1pk: `RES#${residentId}`,
    gsi1sk: `RPT#${createdAt}`,
  }),
  /** Resident's visit passes: gsi1pk = RES#<id>, gsi1sk = PASS#<createdAt> */
  visitPassByResident: (residentId: string, createdAt: string) => ({
    gsi1pk: `RES#${residentId}`,
    gsi1sk: `PASS#${createdAt}`,
  }),
  /** Payment receipts uploaded by a resident: gsi1pk = RES#<id>, gsi1sk = RCPT#<createdAt> */
  receiptByResident: (residentId: string, createdAt: string) => ({
    gsi1pk: `RES#${residentId}`,
    gsi1sk: `RCPT#${createdAt}`,
  }),
  /** Unit charges: gsi1pk = UNIT#<id>, gsi1sk = CHG#<period>#<chargeId> */
  chargeByUnit: (unitId: string, period: string, chargeId: string) => ({
    gsi1pk: `UNIT#${unitId}`,
    gsi1sk: `CHG#${period}#${chargeId}`,
  }),
  /** Unit payments: gsi1pk = UNIT#<id>, gsi1sk = PAY#<createdAt> */
  paymentByUnit: (unitId: string, createdAt: string) => ({
    gsi1pk: `UNIT#${unitId}`,
    gsi1sk: `PAY#${createdAt}`,
  }),
} as const;

export const GSI2 = {
  /** Guard queue: gsi2pk = BLDG#<id>#ST#<status>, gsi2sk = <createdAt> */
  packageByStatus: (buildingId: string, status: string, createdAt: string) => ({
    gsi2pk: `BLDG#${buildingId}#ST#${status}`,
    gsi2sk: createdAt,
  }),
  /** Building reservations (admin calendar): gsi2pk = BLDG#<id>#RESV, gsi2sk = <date>#<startTime> */
  reservationByBuilding: (buildingId: string, date: string, startTime: string) => ({
    gsi2pk: `BLDG#${buildingId}#RESV`,
    gsi2sk: `${date}#${startTime}`,
  }),
  /** Active visits (guard/admin): gsi2pk = BLDG#<id>#VISIT#ACTIVE, gsi2sk = <checkInAt> */
  visitByBuilding: (buildingId: string, checkInAt: string) => ({
    gsi2pk: `BLDG#${buildingId}#VISIT#ACTIVE`,
    gsi2sk: checkInAt,
  }),
  /** Building charges by period: gsi2pk = BLDG#<id>#CHG#<period>, gsi2sk = <unitNumber>#<chargeId> */
  chargeByBuilding: (buildingId: string, period: string, unitNumber: string, chargeId: string) => ({
    gsi2pk: `BLDG#${buildingId}#CHG#${period}`,
    gsi2sk: `${unitNumber}#${chargeId}`,
  }),
  /** Building payments by period: gsi2pk = BLDG#<id>#PAY#<period>, gsi2sk = <createdAt> */
  paymentByBuilding: (buildingId: string, period: string, createdAt: string) => ({
    gsi2pk: `BLDG#${buildingId}#PAY#${period}`,
    gsi2sk: createdAt,
  }),
} as const;

export const GSI3 = {
  /** Pickup code lookup: gsi3pk = CODE#<pin> */
  pickupCode: (code: string) => ({
    gsi3pk: `CODE#${code}`,
  }),
  /** Visit badge lookup by token: gsi3pk = VISIT#<token> */
  visitBadge: (token: string) => ({
    gsi3pk: `VISIT#${token}`,
  }),
  /** Resident-issued visit pass lookup by token: gsi3pk = PASS#<token> */
  visitPass: (token: string) => ({
    gsi3pk: `PASS#${token}`,
  }),
} as const;

// ─── GSI Index Names ─────────────────────────────────────────────────────

export const GSI_NAMES = {
  GSI1: "GSI1",
  GSI2: "GSI2",
  GSI3: "GSI3",
} as const;

// ─── Package Expiration ──────────────────────────────────────────────────

/**
 * Packages are kept 180 days, like their photos and signatures (S3 lifecycle).
 * The daily job extends the ones still waiting, so a package never vanishes
 * from the system while it is in the booth.
 */
export const PACKAGE_TTL_DAYS = 180;
