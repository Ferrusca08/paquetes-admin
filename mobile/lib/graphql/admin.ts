/**
 * GraphQL operations used only by the administration app (app/(admin)).
 * Every field here is admin-only on the backend (cognito group "admins").
 */

export const adminListBuildings = /* GraphQL */ `
  query AdminListBuildings {
    listBuildings(limit: 200) { items { id name address plan { modules guardStations adminSeats } } }
  }
`;

export const adminCountPackages = /* GraphQL */ `
  query AdminCountPackages($buildingId: ID!, $status: PackageStatus!) {
    listPackagesByStatus(buildingId: $buildingId, status: $status, limit: 500) { items { id createdAt } }
  }
`;

// ─── Incidencias ──────────────────────────────────────────────

export const adminListReports = /* GraphQL */ `
  query AdminListReports($buildingId: ID!) {
    listReports(buildingId: $buildingId) {
      items { id residentName towerName unitNumber category description status createdAt resolvedAt photoUrls }
    }
  }
`;

export const adminSetReportStatus = /* GraphQL */ `
  mutation AdminSetReportStatus($buildingId: ID!, $reportId: ID!, $status: ReportStatus!) {
    setReportStatus(buildingId: $buildingId, reportId: $reportId, status: $status) { id status resolvedAt }
  }
`;

// ─── Finanzas ─────────────────────────────────────────────────

const CHARGE_FIELDS = `id unitId towerName unitNumber residentName type status description amount lateFee
  totalDue period dueDate paidAmount paidAt createdAt waivedAmount statusNote statusChangedAt daysOverdue openingBalance`;

export const adminFinanceSummary = /* GraphQL */ `
  query AdminFinanceSummary($buildingId: ID!, $period: String!) {
    getFinanceSummary(buildingId: $buildingId, period: $period) {
      period totalCharged totalCollected totalPending totalOverdue totalWaived unitsTotal unitsPaid unitsOverdue
    }
  }
`;

export const adminFinanceConfig = /* GraphQL */ `
  query AdminFinanceConfig($buildingId: ID!) {
    getFinanceConfig(buildingId: $buildingId) { monthlyFee gracePeriodDays lateFeePercent bankName bankClabe bankHolder }
  }
`;

export const adminListCharges = /* GraphQL */ `
  query AdminListCharges($buildingId: ID!, $period: String, $limit: Int, $nextToken: String) {
    listCharges(buildingId: $buildingId, period: $period, limit: $limit, nextToken: $nextToken) {
      items { ${CHARGE_FIELDS} }
      nextToken
    }
  }
`;

export const adminListPayments = /* GraphQL */ `
  query AdminListPayments($buildingId: ID!, $period: String, $limit: Int, $nextToken: String) {
    listPayments(buildingId: $buildingId, period: $period, limit: $limit, nextToken: $nextToken) {
      items { id unitId chargeId towerName unitNumber residentName amount method speiReference notes registeredBy createdAt }
      nextToken
    }
  }
`;

export const adminListBalances = /* GraphQL */ `
  query AdminListBalances($buildingId: ID!) {
    listBalances(buildingId: $buildingId) {
      items { unitId towerName unitNumber residentName balance speiReference lastPaymentAt standing overdueAmount openCharges }
    }
  }
`;

export const adminSetChargeStatus = /* GraphQL */ `
  mutation AdminSetChargeStatus($input: SetChargeStatusInput!) {
    setChargeStatus(input: $input) { ${CHARGE_FIELDS} }
  }
`;

export const adminGenerateMonthlyCharges = /* GraphQL */ `
  mutation AdminGenerateMonthlyCharges($input: GenerateMonthlyChargesInput!) {
    generateMonthlyCharges(input: $input)
  }
`;

export const adminApplyLateFees = /* GraphQL */ `
  mutation AdminApplyLateFees($buildingId: ID!) {
    applyLateFees(buildingId: $buildingId)
  }
`;

export const adminListReceipts = /* GraphQL */ `
  query AdminListReceipts($buildingId: ID!, $status: ReceiptStatus) {
    listPaymentReceipts(buildingId: $buildingId, status: $status) {
      items { id unitId residentName towerName unitNumber amount paidDate method notes status reviewNote imageUrl createdAt }
    }
  }
`;

export const adminReviewReceipt = /* GraphQL */ `
  mutation AdminReviewReceipt($input: ReviewPaymentReceiptInput!) {
    reviewPaymentReceipt(input: $input) { id status }
  }
`;

// ─── Residentes ───────────────────────────────────────────────

export const adminListResidents = /* GraphQL */ `
  query AdminListResidents($buildingId: ID!) {
    listResidents(buildingId: $buildingId, limit: 1000) {
      items { id fullName phone email towerName unitNumber unitId appStatus }
    }
  }
`;

export const adminResendInvitation = /* GraphQL */ `
  mutation AdminResendInvitation($buildingId: ID!, $residentId: ID!) {
    resendInvitation(buildingId: $buildingId, residentId: $residentId)
  }
`;

// ─── Avisos ───────────────────────────────────────────────────

export const adminListAnnouncements = /* GraphQL */ `
  query AdminListAnnouncements($buildingId: ID!) {
    listAnnouncements(buildingId: $buildingId) { items { id title body createdAt } }
  }
`;

export const adminCreateAnnouncement = /* GraphQL */ `
  mutation AdminCreateAnnouncement($input: CreateAnnouncementInput!) {
    createAnnouncement(input: $input) { id title body createdAt }
  }
`;

export const adminDeleteAnnouncement = /* GraphQL */ `
  mutation AdminDeleteAnnouncement($buildingId: ID!, $announcementId: ID!) {
    deleteAnnouncement(buildingId: $buildingId, announcementId: $announcementId)
  }
`;

// Amenity bookings that cost: receipts to review
export const adminListReservationPayments = /* GraphQL */ `
  query AdminListReservationPayments($buildingId: ID!, $fromDate: String!, $toDate: String!) {
    listReservations(buildingId: $buildingId, fromDate: $fromDate, toDate: $toDate) {
      items {
        id amenityName residentName towerName unitNumber date startTime endTime fullDay
        payment { status amount bankName account holder concept payBy sentAt receiptUrl reviewBy attempts { result receiptUrl reviewedAt reason detail auto } }
      }
    }
  }
`;

export const adminReviewReservationPayment = /* GraphQL */ `
  mutation AdminReviewReservationPayment($input: ReviewReservationPaymentInput!) {
    reviewReservationPayment(input: $input) { id payment { status } }
  }
`;
