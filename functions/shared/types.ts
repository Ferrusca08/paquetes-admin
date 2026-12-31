/**
 * UrbantIA — TypeScript interfaces matching the GraphQL schema
 */

export enum PackageStatus {
  RECIBIDO = "RECIBIDO",
  NOTIFICADO = "NOTIFICADO",
  ENTREGADO = "ENTREGADO",
  /** Legacy: no longer assigned; old records are hidden from the lists. */
  DEVUELTO = "DEVUELTO",
  EXPIRADO = "EXPIRADO",
}

export enum UserRole {
  GUARD = "GUARD",
  RESIDENT = "RESIDENT",
  ADMIN = "ADMIN",
}

// ─── DynamoDB Item Shapes ────────────────────────────────────────────────

export interface PackageItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk: string;
  gsi2sk: string;
  gsi3pk: string;
  entityType: "PACKAGE";
  id: string;
  buildingId: string;
  towerId: string;
  unitId: string;
  residentId: string;
  residentName: string;
  recipientName?: string;
  packageType?: string;
  packageDescription?: string;
  towerName?: string;
  unitNumber?: string;
  status: PackageStatus;
  carrier?: string;
  trackingNumber?: string;
  labelPhotoKey?: string;
  evidencePhotoKey?: string;
  pickupCode: string;
  ocrRawData?: string;
  registeredBy: string;
  receivedByName?: string;
  deliveredBy?: string;
  deliveredByName?: string;
  deliveredAt?: string;
  deliveryMethod?: "CODE" | "SHARED" | "SIGNATURE" | "SIGNATURE_NO_CODE" | "OFFLINE_SIGNATURE";
  /** Token of the pickup slip the resident shared (someone else picks it up). */
  shareToken?: string;
  sharePickerName?: string;
  /** Guard told the resident in person / by intercom (units without the app). */
  noticeVia?: string;
  noticeAt?: string;
  noticeBy?: string;
  /** Forgotten-package escalation (reminder-handler): see shared/forgotten.ts. */
  escalationStage?: "NINGUNO" | "RECORDATORIO" | "ADMINISTRACION";
  escalatedAt?: string;
  reminderCount?: number;
  lastReminderAt?: string;
  /** Legacy (DEVUELTO). */
  returnedAt?: string;
  returnedByName?: string;
  returnReason?: string;
  /** Registered while the guard had no connection (synced later). */
  registeredOffline?: boolean;
  pickedUpByName?: string;
  signatureKey?: string;
  notifiedAt?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  ttl?: number;
}

/** Lookup item for a shared pickup slip: PK=PKGSHARE#<token>, SK=META. */
export interface PackageShareItem {
  PK: string;
  SK: string;
  entityType: "PACKAGE_SHARE";
  token: string;
  buildingId: string;
  packageId: string;
  residentId: string;
  pickerName?: string;
  createdAt: string;
  ttl: number;
}

export interface BuildingItem {
  PK: string;
  SK: string;
  entityType: "BUILDING";
  id: string;
  name: string;
  address: string;
  createdAt: string;
  updatedAt: string;
  /** What the building contracted; absent = every module (see shared/modules.ts). */
  plan?: import("./modules.js").BuildingPlan;
}

export interface TowerItem {
  PK: string;
  SK: string;
  entityType: "TOWER";
  id: string;
  buildingId: string;
  name: string;
  createdAt: string;
}

export interface UnitItem {
  PK: string;
  SK: string;
  gsi1pk?: string;
  gsi1sk?: string;
  entityType: "UNIT";
  id: string;
  buildingId: string;
  towerId: string;
  number: string;
  towerName?: string;
  /** This apartment's own fee; absent = the building's general fee. 0 = pays nothing. */
  monthlyFee?: number;
  createdAt: string;
}

export interface ResidentItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  entityType: "RESIDENT";
  id: string;
  buildingId: string;
  towerId: string;
  unitId: string;
  cognitoUserId?: string;
  fullName: string;
  nameNormalized: string;
  phone?: string;
  email?: string;
  towerName?: string;
  unitNumber?: string;
  pushToken?: string;
  /** Account created by an import; its invitation has not been sent. */
  invitePending?: boolean;
  createdAt: string;
}

export enum AmenityStatus {
  ACTIVE = "ACTIVE",
  OUT_OF_SERVICE = "OUT_OF_SERVICE",
}

/** How an amenity is booked: fixed turns, free start and end, or the whole day. */
export type BookingMode = "BLOCKS" | "FREE" | "FULL_DAY";

export interface AmenityItem {
  PK: string;
  SK: string;
  entityType: "AMENITY";
  id: string;
  buildingId: string;
  name: string;
  category?: string;
  description?: string;
  capacity: number; // cupo por bloque (1 = exclusivo)
  slotMinutes: number; // duración del bloque (solo BLOCKS)
  bookingMode?: BookingMode; // ausente = BLOCKS
  openTime: string; // HH:MM
  closeTime: string; // HH:MM
  days: number[]; // 0=domingo … 6=sábado
  /** Booking it costs money: how much and where to transfer (see amenities-resolver/payments.ts). */
  requiresPayment?: boolean;
  price?: number;
  payBank?: string;
  payAccount?: string;
  payHolder?: string;
  payConcept?: string;
  /** Administration's phone, for questions about a payment. */
  payPhone?: string;
  status: AmenityStatus;
  createdAt: string;
  updatedAt: string;
}

/** One receipt that was reviewed (or a payment taken at the office: no photo). */
export interface PaymentAttempt {
  result: "APPROVED" | "REJECTED";
  s3Key?: string;
  sentAt?: string;
  reviewedAt: string;
  /** Rejected: short reason from the list, and the explanation. */
  reason?: string;
  detail?: string;
  /** Nobody reviewed it in time. */
  auto?: boolean;
}

/** Payment of a booking. The details are copied, so later changes to the amenity don't alter it. */
export interface ReservationPayment {
  status: "PENDING" | "IN_REVIEW" | "PAID";
  amount: number;
  bankName: string;
  account: string;
  holder: string;
  concept: string;
  /** ISO. Still PENDING after this = the booking is dropped. */
  payBy: string;
  phone?: string;
  s3Key?: string;
  sentAt?: string;
  /** ISO. Still IN_REVIEW after this = approved by itself. */
  reviewBy?: string;
  /** Why the last receipt was rejected (short reason). */
  note?: string;
  attempts?: PaymentAttempt[];
  /** Set on the copy kept after the booking is gone. */
  closed?: "EXPIRED" | "CANCELLED";
  reviewedAt?: string;
  reviewedBy?: string;
}

export interface ReservationItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk: string;
  gsi2sk: string;
  entityType: "RESERVATION";
  id: string;
  buildingId: string;
  amenityId: string;
  amenityName: string;
  residentId: string;
  residentName: string;
  towerName?: string;
  unitNumber?: string;
  date: string; // YYYY-MM-DD
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  /** Counters it holds (see amenities-resolver); absent = [startTime]. */
  cells?: string[];
  fullDay?: boolean;
  payment?: ReservationPayment;
  guests?: number;
  createdAt: string;
}

export interface SlotCounterItem {
  PK: string;
  SK: string;
  entityType: "SLOT";
  count: number;
}

export enum VisitStatus {
  ACTIVE = "ACTIVE",
  ENDED = "ENDED",
}

export enum VisitPassStatus {
  ACTIVE = "ACTIVE",
  REVOKED = "REVOKED",
}

/** A QR pass a resident issues ahead of time for their visitor. */
export interface VisitPassItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  gsi3pk: string;
  entityType: "VISIT_PASS";
  id: string;
  buildingId: string;
  residentId: string;
  residentName?: string;
  towerId: string;
  towerName?: string;
  unitId: string;
  unitNumber?: string;
  visitorName: string;
  notes?: string;
  /** Inclusive YYYY-MM-DD window, America/Mexico_City */
  validFrom: string;
  validUntil: string;
  /** null/undefined = unlimited entries within the window */
  maxUses?: number | null;
  uses: number;
  lastUsedAt?: string;
  status: VisitPassStatus;
  passToken: string;
  createdAt: string;
  ttl?: number;
  /**
   * GROUP = event pass (one QR, `uses` counts people). STAFF = recurring pass
   * for household staff (days + hours). GUEST = short-stay guest (Airbnb).
   * Absent = INDIVIDUAL.
   */
  kind?: "INDIVIDUAL" | "GROUP" | "STAFF" | "GUEST";
  /** STAFF: weekdays allowed (0 = domingo … 6 = sábado), building timezone. */
  days?: number[];
  /** STAFF: allowed hours "HH:mm" (building timezone). */
  startTime?: string;
  endTime?: string;
}

export interface CreateVisitPassInput {
  visitorName: string;
  validFrom: string;
  validUntil: string;
  maxUses?: number | null;
  notes?: string;
  kind?: string;
  days?: number[];
  startTime?: string;
  endTime?: string;
  /** Staff only: create the pass on behalf of this resident. */
  buildingId?: string;
  residentId?: string;
}

export interface VisitItem {
  PK: string;
  SK: string;
  gsi2pk: string;
  gsi2sk: string;
  gsi3pk: string;
  entityType: "VISIT";
  id: string;
  buildingId: string;
  visitorName: string;
  towerId: string;
  towerName?: string;
  unitId: string;
  unitNumber?: string;
  residentId?: string;
  status: VisitStatus;
  badgeToken: string;
  checkInAt: string;
  checkOutAt?: string;
  registeredBy: string;
  /** Set when the visit was admitted from a resident's pass */
  passId?: string;
}

// ─── Finance ────────────────────────────────────────────────────────────

export enum ChargeType {
  MONTHLY = "MONTHLY",
  EXTRAORDINARY = "EXTRAORDINARY",
}

export enum ChargeStatus {
  PENDING = "PENDING",
  PAID = "PAID",
  OVERDUE = "OVERDUE",
  PARTIAL = "PARTIAL",
  WAIVED = "WAIVED",
}

export enum PaymentMethod {
  SPEI = "SPEI",
  CASH = "CASH",
  CHECK = "CHECK",
  DEPOSIT = "DEPOSIT",
  OTHER = "OTHER",
}

export interface FinanceConfigItem {
  PK: string;
  SK: string;
  entityType: "FINANCE_CONFIG";
  buildingId: string;
  monthlyFee: number;
  gracePeriodDays: number;
  lateFeePercent: number;
  bankName?: string;
  bankClabe?: string;
  bankHolder?: string;
  /** Administration's phone, for questions about a payment. */
  adminPhone?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChargeItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk: string;
  gsi2sk: string;
  entityType: "CHARGE";
  id: string;
  buildingId: string;
  unitId: string;
  towerName?: string;
  unitNumber?: string;
  residentName?: string;
  type: ChargeType;
  status: ChargeStatus;
  description: string;
  amount: number;
  lateFee: number;
  totalDue: number;
  period: string; // YYYY-MM
  dueDate: string; // YYYY-MM-DD
  paidAmount: number;
  paidAt?: string;
  createdAt: string;
  /** Debt brought from the previous system: never gets an automatic late fee. */
  openingBalance?: boolean;
  waivedAmount?: number;
  statusNote?: string;
  statusChangedAt?: string;
  statusHistory?: { from: string; to: string; at: string; by: string; note?: string }[];
}

export type ReceiptStatus = "PENDING" | "APPROVED" | "REJECTED";

/** Proof of payment (photo of a transfer/deposit) uploaded by a resident. */
export interface PaymentReceiptItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  entityType: "PAYMENT_RECEIPT";
  id: string;
  buildingId: string;
  unitId: string;
  residentId: string;
  residentName?: string;
  towerName?: string;
  unitNumber?: string;
  amount: number;
  paidDate: string; // YYYY-MM-DD
  method: PaymentMethod;
  notes?: string;
  s3Key: string;
  status: ReceiptStatus;
  /** Rejected: short reason, and its explanation. */
  reviewNote?: string;
  reviewDetail?: string;
  /** Approved: charge it went to, and what the resident had written if it was registered for another amount. */
  appliedTo?: string;
  sentAmount?: number;
  reviewedBy?: string;
  reviewedAt?: string;
  paymentId?: string;
  createdAt: string;
}

export interface PaymentItem {
  PK: string;
  SK: string;
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk: string;
  gsi2sk: string;
  entityType: "PAYMENT";
  id: string;
  buildingId: string;
  unitId: string;
  chargeId?: string;
  towerName?: string;
  unitNumber?: string;
  residentName?: string;
  amount: number;
  method: PaymentMethod;
  speiReference?: string;
  notes?: string;
  registeredBy: string;
  createdAt: string;
}

export interface UnitBalanceItem {
  PK: string;
  SK: string;
  entityType: "BALANCE";
  unitId: string;
  buildingId: string;
  towerName?: string;
  unitNumber?: string;
  residentName?: string;
  balance: number; // positive = owes money, negative = credit
  speiReference: string;
  lastPaymentAt?: string;
  updatedAt: string;
}

// ─── Finance Input Types ────────────────────────────────────────────────

export interface SetFinanceConfigInput {
  buildingId: string;
  monthlyFee: number;
  gracePeriodDays?: number;
  lateFeePercent?: number;
  bankName?: string;
  bankClabe?: string;
  bankHolder?: string;
  adminPhone?: string | null;
}

export interface CreateChargeInput {
  buildingId: string;
  unitId: string;
  type: ChargeType;
  description: string;
  amount: number;
  dueDate: string;
  period: string;
}

export interface GenerateMonthlyChargesInput {
  buildingId: string;
  period: string;
  dueDate: string;
}

export interface RegisterPaymentInput {
  buildingId: string;
  unitId: string;
  chargeId?: string;
  amount: number;
  method: PaymentMethod;
  speiReference?: string;
  notes?: string;
}

// ─── AppSync Event Types ─────────────────────────────────────────────────

export interface AppSyncResolverEvent<TArgs = Record<string, unknown>> {
  info: {
    fieldName: string;
    parentTypeName: string;
    selectionSetList: string[];
    selectionSetGraphQL: string;
  };
  arguments: TArgs;
  identity: {
    sub: string;
    username: string;
    claims: Record<string, string>;
    groups?: string[];
  };
  source: Record<string, unknown> | null;
  request: {
    headers: Record<string, string>;
  };
  stash: Record<string, unknown>;
}

// ─── GraphQL Input Types ─────────────────────────────────────────────────

export interface RegisterPackageInput {
  buildingId: string;
  towerId: string;
  unitId: string;
  residentId: string;
  carrier?: string;
  trackingNumber?: string;
  labelPhotoKey?: string;
  receivedByName?: string;
  recipientName?: string;
  packageType?: string;
  packageDescription?: string;
  clientId?: string;
  receivedAt?: string;
}

export interface ConfirmPickupInput {
  buildingId: string;
  packageId: string;
  pickupCode?: string;
  evidencePhotoKey?: string;
  signatureSvg?: string;
  pickedUpByName?: string;
  offline?: boolean;
  deliveredAt?: string;
  /** Unit has the app but the person has no code: signature + ID photo. */
  noCode?: boolean;
  /** The person showed the pickup slip the resident shared (QR). */
  shareToken?: string;
}

export interface GetUploadUrlInput {
  buildingId: string;
  fileExtension: string;
  purpose: string;
}

export interface CreateBuildingInput {
  name: string;
  address: string;
}

export interface UpdateBuildingInput {
  id: string;
  name?: string;
  address?: string;
}

export interface CreateTowerInput {
  buildingId: string;
  name: string;
}

export interface CreateUnitInput {
  buildingId: string;
  towerId: string;
  number: string;
}

export interface CreateResidentInput {
  buildingId: string;
  towerId: string;
  unitId: string;
  fullName: string;
  phone?: string;
  email?: string;
}

export interface UpdateResidentInput {
  id: string;
  buildingId: string;
  fullName?: string;
  phone?: string;
  email?: string;
}

export interface CreateAmenityInput {
  buildingId: string;
  name: string;
  category?: string;
  description?: string;
  capacity: number;
  slotMinutes: number;
  bookingMode?: BookingMode;
  openTime: string;
  closeTime: string;
  days: number[];
  requiresPayment?: boolean | null;
  price?: number | null;
  payBank?: string | null;
  payAccount?: string | null;
  payHolder?: string | null;
  payConcept?: string | null;
  payPhone?: string | null;
}

export interface UpdateAmenityInput {
  id: string;
  buildingId: string;
  name?: string;
  category?: string;
  description?: string;
  capacity?: number;
  slotMinutes?: number;
  bookingMode?: BookingMode;
  openTime?: string;
  closeTime?: string;
  days?: number[];
  requiresPayment?: boolean | null;
  price?: number | null;
  payBank?: string | null;
  payAccount?: string | null;
  payHolder?: string | null;
  payConcept?: string | null;
  payPhone?: string | null;
}

export interface CreateReservationInput {
  buildingId: string;
  amenityId: string;
  residentId: string;
  date: string; // YYYY-MM-DD
  startTime: string; // HH:MM
  /** FREE amenities only. */
  endTime?: string;
  guests?: number;
}

export interface CheckInVisitInput {
  buildingId: string;
  visitorName: string;
  towerId: string;
  unitId: string;
  residentId?: string;
  /** Offline replay: idempotency key (becomes the visit id), real time and badge token. */
  clientId?: string;
  at?: string;
  badgeToken?: string;
}

// ─── Community: announcements, reports, documents ────────────────────────────

export interface AnnouncementItem {
  PK: string;
  SK: string;
  entityType: "ANNOUNCEMENT";
  id: string;
  buildingId: string;
  title: string;
  body: string;
  createdBy: string;
  createdAt: string;
}

export enum ReportStatus {
  OPEN = "OPEN",
  RESOLVED = "RESOLVED",
}

export interface ReportItem {
  PK: string;
  SK: string;
  gsi1pk?: string;
  gsi1sk?: string;
  entityType: "REPORT";
  id: string;
  buildingId: string;
  residentId: string;
  residentName?: string;
  towerName?: string;
  unitNumber?: string;
  category: string;
  description: string;
  status: ReportStatus;
  createdAt: string;
  resolvedAt?: string;
  photoKeys?: string[];
}

// ─── Operations: service schedules, staff shifts, maintenance ────────────────

export enum ServiceCategory {
  GARBAGE = "GARBAGE",
  CLEANING = "CLEANING",
  GARDENING = "GARDENING",
  FUMIGATION = "FUMIGATION",
  WATER = "WATER",
  OTHER = "OTHER",
}

export interface ServiceScheduleItem {
  PK: string;
  SK: string;
  entityType: "SERVICE_SCHEDULE";
  id: string;
  buildingId: string;
  title: string;
  category: ServiceCategory;
  days: number[]; // 0=domingo … 6=sábado
  startTime: string; // HH:MM
  endTime?: string; // HH:MM
  notes?: string;
  visibleToResidents: boolean;
  createdAt: string;
  updatedAt: string;
}

export enum StaffRole {
  GUARD = "GUARD",
  CLEANING = "CLEANING",
  MAINTENANCE = "MAINTENANCE",
  CONCIERGE = "CONCIERGE",
  ADMINISTRATION = "ADMINISTRATION",
  OTHER = "OTHER",
}

export interface ShiftItem {
  PK: string;
  SK: string;
  entityType: "SHIFT";
  id: string;
  buildingId: string;
  personName: string;
  role: StaffRole;
  phone?: string;
  guardId?: string;
  days: number[];
  startTime: string; // HH:MM
  endTime: string; // HH:MM — earlier than startTime means the shift crosses midnight
  notes?: string;
  visibleToResidents: boolean;
  createdAt: string;
  updatedAt: string;
}

export enum MaintenanceStatus {
  PENDING = "PENDING",
  IN_PROGRESS = "IN_PROGRESS",
  DONE = "DONE",
  CANCELLED = "CANCELLED",
}

export enum MaintenancePriority {
  LOW = "LOW",
  MEDIUM = "MEDIUM",
  HIGH = "HIGH",
}

export interface MaintenanceItem {
  PK: string;
  SK: string;
  entityType: "MAINTENANCE";
  id: string;
  buildingId: string;
  title: string;
  description?: string;
  area?: string;
  priority: MaintenancePriority;
  status: MaintenanceStatus;
  scheduledDate: string; // YYYY-MM-DD
  scheduledTime?: string; // HH:MM
  assignedTo?: string;
  cost?: number;
  visibleToResidents: boolean;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveServiceScheduleInput {
  id?: string;
  buildingId: string;
  title: string;
  category: ServiceCategory;
  days: number[];
  startTime: string;
  endTime?: string;
  notes?: string;
  visibleToResidents?: boolean;
}

export interface SaveShiftInput {
  id?: string;
  buildingId: string;
  personName: string;
  role: StaffRole;
  phone?: string;
  guardId?: string;
  days: number[];
  startTime: string;
  endTime: string;
  notes?: string;
  visibleToResidents?: boolean;
}

export interface SaveMaintenanceInput {
  id?: string;
  buildingId: string;
  title: string;
  description?: string;
  area?: string;
  priority?: MaintenancePriority;
  scheduledDate: string;
  scheduledTime?: string;
  assignedTo?: string;
  cost?: number;
  visibleToResidents?: boolean;
}

export interface DocumentItem {
  PK: string;
  SK: string;
  entityType: "DOCUMENT";
  id: string;
  buildingId: string;
  title: string;
  s3Key: string;
  createdBy: string;
  createdAt: string;
}
