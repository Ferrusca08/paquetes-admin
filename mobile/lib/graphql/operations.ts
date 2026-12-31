// ============================================================
// UrbantIA — GraphQL Operations (Queries & Mutations)
// ============================================================

// ─── Fragment ────────────────────────────────────────────────

const PACKAGE_FIELDS = /* GraphQL */ `
  id buildingId towerId unitId residentId
  residentName recipientName packageType packageDescription towerName unitNumber
  status carrier trackingNumber
  labelPhotoKey evidencePhotoKey
  pickupCode registeredBy receivedByName deliveredBy deliveredByName deliveredAt
  deliveryMethod pickedUpByName
  notifiedAt noticeVia noticeAt residentReachable createdAt updatedAt expiresAt
  shareToken sharedPickerName
  escalationStage reminderCount
`;

// Same as PACKAGE_FIELDS but WITHOUT pickupCode — the pickup code must only
// ever reach the resident, never the guard's browseable lists.
const GUARD_PACKAGE_FIELDS = /* GraphQL */ `
  id buildingId towerId unitId residentId
  residentName recipientName packageType packageDescription towerName unitNumber
  status carrier trackingNumber
  labelPhotoKey evidencePhotoKey
  registeredBy receivedByName deliveredBy deliveredByName deliveredAt
  notifiedAt createdAt updatedAt expiresAt
  escalationStage reminderCount
`;

// ─── Queries ─────────────────────────────────────────────────

/** Only what the caseta home counts. */
export const countPackagesByStatus = /* GraphQL */ `
  query CountPackagesByStatus($buildingId: ID!, $status: PackageStatus!, $limit: Int) {
    listPackagesByStatus(buildingId: $buildingId, status: $status, limit: $limit) { items { id createdAt deliveredAt } }
  }
`;

export const listPackagesByStatus = /* GraphQL */ `
  query ListPackagesByStatus(
    $buildingId: ID!
    $status: PackageStatus!
    $limit: Int
    $nextToken: String
  ) {
    listPackagesByStatus(
      buildingId: $buildingId
      status: $status
      limit: $limit
      nextToken: $nextToken
    ) {
      items { ${GUARD_PACKAGE_FIELDS} }
      nextToken
    }
  }
`;

export const listMyPackages = /* GraphQL */ `
  query ListMyPackages($residentId: ID!, $limit: Int, $nextToken: String) {
    listMyPackages(residentId: $residentId, limit: $limit, nextToken: $nextToken) {
      items { ${PACKAGE_FIELDS} }
      nextToken
    }
  }
`;

export const getPackage = /* GraphQL */ `
  query GetPackage($buildingId: ID!, $packageId: ID!) {
    getPackage(buildingId: $buildingId, packageId: $packageId) {
      ${PACKAGE_FIELDS}
      signatureUrl signatureMissing evidencePhotoUrl evidenceMissing
    }
  }
`;

export const verifyPickupCode = /* GraphQL */ `
  query VerifyPickupCode($code: String!) {
    verifyPickupCode(code: $code) {
      ${PACKAGE_FIELDS}
    }
  }
`;

export const searchResidents = /* GraphQL */ `
  query SearchResidents($buildingId: ID!, $query: String!, $limit: Int) {
    searchResidents(buildingId: $buildingId, query: $query, limit: $limit) {
      items {
        id buildingId towerId unitId
        fullName phone email towerName unitNumber householdNames createdAt
      }
    }
  }
`;

export const listTowers = /* GraphQL */ `
  query ListTowers($buildingId: ID!, $limit: Int) {
    listTowers(buildingId: $buildingId, limit: $limit) {
      items { id name }
    }
  }
`;

export const listResidents = /* GraphQL */ `
  query ListResidents($buildingId: ID!, $limit: Int, $nextToken: String) {
    listResidents(buildingId: $buildingId, limit: $limit, nextToken: $nextToken) {
      nextToken
      items {
        id buildingId towerId unitId
        fullName phone email towerName unitNumber householdNames createdAt
      }
    }
  }
`;

// ─── Household (resident): people who live with them ─────────
export const listMyHousehold = /* GraphQL */ `
  query ListMyHousehold {
    listMyHousehold { id fullName relation createdAt }
  }
`;

export const addHouseholdMember = /* GraphQL */ `
  mutation AddHouseholdMember($input: AddHouseholdMemberInput!) {
    addHouseholdMember(input: $input) { id fullName relation createdAt }
  }
`;

export const removeHouseholdMember = /* GraphQL */ `
  mutation RemoveHouseholdMember($id: ID!) {
    removeHouseholdMember(id: $id)
  }
`;

export const deleteMyAccount = /* GraphQL */ `
  mutation DeleteMyAccount {
    deleteMyAccount
  }
`;

export const listBuildings = /* GraphQL */ `
  query ListBuildings($limit: Int) {
    listBuildings(limit: $limit) {
      items { id name address createdAt }
    }
  }
`;

// ─── Mutations ───────────────────────────────────────────────

export const registerPackage = /* GraphQL */ `
  mutation RegisterPackage($input: RegisterPackageInput!) {
    registerPackage(input: $input) {
      ${GUARD_PACKAGE_FIELDS}
    }
  }
`;

// ─── Shared pickup slip (resident → whoever picks up; guard scans) ─────

export const sharePackagePickup = /* GraphQL */ `
  mutation SharePackagePickup($buildingId: ID!, $packageId: ID!, $pickerName: String) {
    sharePackagePickup(buildingId: $buildingId, packageId: $packageId, pickerName: $pickerName) {
      shareToken pickerName shareUrlPath
    }
  }
`;

export const revokePackagePickupShare = /* GraphQL */ `
  mutation RevokePackagePickupShare($buildingId: ID!, $packageId: ID!) {
    revokePackagePickupShare(buildingId: $buildingId, packageId: $packageId)
  }
`;

export const verifyPackagePickupShare = /* GraphQL */ `
  query VerifyPackagePickupShare($token: String!) {
    verifyPackagePickupShare(token: $token) {
      ${GUARD_PACKAGE_FIELDS}
      sharedPickerName
    }
  }
`;

export const confirmPickup = /* GraphQL */ `
  mutation ConfirmPickup($input: ConfirmPickupInput!) {
    confirmPickup(input: $input) {
      ${GUARD_PACKAGE_FIELDS}
    }
  }
`;

// Guard: pending packages by unit ("Dublin 1003"), with app-account status.
export const findUnitPendingPackages = /* GraphQL */ `
  query FindUnitPendingPackages($buildingId: ID!, $query: String!) {
    findUnitPendingPackages(buildingId: $buildingId, query: $query) {
      unitId towerId towerName unitNumber hasActiveAccount residentNames
      packages { ${GUARD_PACKAGE_FIELDS} }
    }
  }
`;

// Guard: packages of a unit delivered in the last N days (default 15), with proof.
export const findUnitDeliveredPackages = /* GraphQL */ `
  query FindUnitDeliveredPackages($buildingId: ID!, $query: String!, $days: Int) {
    findUnitDeliveredPackages(buildingId: $buildingId, query: $query, days: $days) {
      id residentName recipientName packageType packageDescription towerName unitNumber
      carrier trackingNumber createdAt receivedByName
      deliveredAt deliveredByName deliveryMethod pickedUpByName signatureUrl evidencePhotoUrl
      signatureMissing evidenceMissing
    }
  }
`;

// Staff: delivered packages + evidence, with filters (text, dates, method, carrier).
export const searchDeliveredPackages = /* GraphQL */ `
  query SearchDeliveredPackages($buildingId: ID!, $filter: DeliveredPackagesFilter) {
    searchDeliveredPackages(buildingId: $buildingId, filter: $filter) {
      id residentName recipientName packageType packageDescription towerName unitNumber
      carrier trackingNumber createdAt receivedByName
      deliveredAt deliveredByName deliveryMethod pickedUpByName signatureUrl evidencePhotoUrl
      signatureMissing evidenceMissing
    }
  }
`;

// Guard offline cache: every unit with pending packages.
export const pendingPickupSnapshot = /* GraphQL */ `
  query PendingPickupSnapshot($buildingId: ID!) {
    pendingPickupSnapshot(buildingId: $buildingId) {
      unitId towerId towerName unitNumber hasActiveAccount residentNames
      packages { ${GUARD_PACKAGE_FIELDS} }
    }
  }
`;

// Guard names of the building, for the "received by" autocomplete.
export const listGuardNames = /* GraphQL */ `
  query ListGuardNames($buildingId: ID!) {
    listGuardNames(buildingId: $buildingId)
  }
`;

export const getUploadUrl = /* GraphQL */ `
  mutation GetUploadUrl($input: GetUploadUrlInput!) {
    getUploadUrl(input: $input) {
      uploadUrl key expiresIn
    }
  }
`;

export const processLabel = /* GraphQL */ `
  mutation ProcessLabel($input: ProcessLabelInput!) {
    processLabel(input: $input) {
      suggestedName suggestedTowerName suggestedUnitNumber
      suggestedTrackingNumber suggestedCarrier nameCandidates rawText confidence
    }
  }
`;

// ─── Visits (guard) ───────────────────────────────────────────

export const checkInVisit = /* GraphQL */ `
  mutation CheckInVisit($input: CheckInVisitInput!) {
    checkInVisit(input: $input) {
      id visitorName towerName unitNumber status badgeToken checkInAt residentNotified
    }
  }
`;

export const checkOutVisit = /* GraphQL */ `
  mutation CheckOutVisit($token: String!, $at: AWSDateTime) {
    checkOutVisit(token: $token, at: $at) {
      id visitorName status checkOutAt
    }
  }
`;

// ─── Community (resident) ─────────────────────────────────────

export const listAnnouncements = /* GraphQL */ `
  query ListAnnouncements($buildingId: ID!) {
    listAnnouncements(buildingId: $buildingId) {
      items { id title body createdAt }
    }
  }
`;

export const listDocuments = /* GraphQL */ `
  query ListDocuments($buildingId: ID!) {
    listDocuments(buildingId: $buildingId) {
      items { id title createdAt }
    }
  }
`;

export const getDocumentUrl = /* GraphQL */ `
  query GetDocumentUrl($buildingId: ID!, $documentId: ID!) {
    getDocumentUrl(buildingId: $buildingId, documentId: $documentId)
  }
`;

export const listMyReports = /* GraphQL */ `
  query ListMyReports($residentId: ID!) {
    listMyReports(residentId: $residentId) {
      items { id category description status createdAt resolvedAt photoUrls }
    }
  }
`;

export const createReport = /* GraphQL */ `
  mutation CreateReport($input: CreateReportInput!) {
    createReport(input: $input) {
      id category description status createdAt photoUrls
    }
  }
`;

export const getReportUploadUrl = /* GraphQL */ `
  mutation GetReportUploadUrl($fileExtension: String!) {
    getReportUploadUrl(fileExtension: $fileExtension) { uploadUrl uploadKey }
  }
`;

// ─── Amenities (resident) ─────────────────────────────────────

export const listAmenities = /* GraphQL */ `
  query ListAmenities($buildingId: ID!) {
    listAmenities(buildingId: $buildingId) {
      items {
        id name category description capacity slotMinutes bookingMode
        openTime closeTime days status requiresPayment price
      }
    }
  }
`;

export const getAmenityAvailability = /* GraphQL */ `
  query GetAmenityAvailability($buildingId: ID!, $amenityId: ID!, $date: String!) {
    getAmenityAvailability(buildingId: $buildingId, amenityId: $amenityId, date: $date) {
      startTime endTime capacity reserved available
    }
  }
`;

const RESERVATION_PAYMENT = 'status amount bankName account holder concept payBy sentAt receiptUrl note phone reviewBy closed attempts { result receiptUrl sentAt reviewedAt reason detail auto }';

export const listMyReservations = /* GraphQL */ `
  query ListMyReservations($residentId: ID!, $includePast: Boolean) {
    listMyReservations(residentId: $residentId, includePast: $includePast) {
      items {
        id amenityName date startTime endTime fullDay guests createdAt
        payment { ${RESERVATION_PAYMENT} }
      }
    }
  }
`;

export const createReservation = /* GraphQL */ `
  mutation CreateReservation($input: CreateReservationInput!) {
    createReservation(input: $input) {
      id amenityName date startTime endTime fullDay
      payment { ${RESERVATION_PAYMENT} }
    }
  }
`;

// Payment of an amenity booking: photo of the transfer, reviewed by the administration
export const getReservationReceiptUploadUrl = /* GraphQL */ `
  mutation GetReservationReceiptUploadUrl($reservationId: ID!, $fileExtension: String!) {
    getReservationReceiptUploadUrl(reservationId: $reservationId, fileExtension: $fileExtension) { uploadUrl uploadKey }
  }
`;

// Payment history of amenities, including bookings that no longer exist
export const myReservationPayments = /* GraphQL */ `
  query MyReservationPayments {
    myReservationPayments {
      id amenityName date startTime endTime fullDay createdAt
      payment { ${RESERVATION_PAYMENT} }
    }
  }
`;

export const sendReservationReceipt = /* GraphQL */ `
  mutation SendReservationReceipt($reservationId: ID!, $uploadKey: String!) {
    sendReservationReceipt(reservationId: $reservationId, uploadKey: $uploadKey) {
      id payment { ${RESERVATION_PAYMENT} }
    }
  }
`;

export const cancelReservation = /* GraphQL */ `
  mutation CancelReservation($buildingId: ID!, $reservationId: ID!) {
    cancelReservation(buildingId: $buildingId, reservationId: $reservationId)
  }
`;

// ─── Finance (admin) ─────────────────────────────────────────

export const getFinanceConfig = /* GraphQL */ `
  query GetFinanceConfig($buildingId: ID!) {
    getFinanceConfig(buildingId: $buildingId) {
      buildingId monthlyFee gracePeriodDays lateFeePercent
      bankName bankClabe bankHolder adminPhone createdAt updatedAt
    }
  }
`;

export const listCharges = /* GraphQL */ `
  query ListCharges(
    $buildingId: ID!
    $period: String
    $status: ChargeStatus
    $limit: Int
    $nextToken: String
  ) {
    listCharges(
      buildingId: $buildingId
      period: $period
      status: $status
      limit: $limit
      nextToken: $nextToken
    ) {
      items {
        id buildingId unitId towerName unitNumber residentName
        type status description amount lateFee totalDue
        period dueDate paidAmount paidAt createdAt
      }
      nextToken
    }
  }
`;

export const listPayments = /* GraphQL */ `
  query ListPayments(
    $buildingId: ID!
    $period: String
    $limit: Int
    $nextToken: String
  ) {
    listPayments(
      buildingId: $buildingId
      period: $period
      limit: $limit
      nextToken: $nextToken
    ) {
      items {
        id buildingId unitId chargeId towerName unitNumber residentName
        amount method speiReference notes registeredBy createdAt
      }
      nextToken
    }
  }
`;

export const listBalances = /* GraphQL */ `
  query ListBalances($buildingId: ID!) {
    listBalances(buildingId: $buildingId) {
      items {
        unitId buildingId towerName unitNumber residentName
        balance speiReference lastPaymentAt updatedAt
      }
      nextToken
    }
  }
`;

export const getFinanceSummary = /* GraphQL */ `
  query GetFinanceSummary($buildingId: ID!, $period: String!) {
    getFinanceSummary(buildingId: $buildingId, period: $period) {
      buildingId period totalCharged totalCollected totalPending
      totalOverdue unitsTotal unitsPaid unitsOverdue
    }
  }
`;

export const setFinanceConfig = /* GraphQL */ `
  mutation SetFinanceConfig($input: SetFinanceConfigInput!) {
    setFinanceConfig(input: $input) {
      buildingId monthlyFee gracePeriodDays lateFeePercent
      bankName bankClabe bankHolder adminPhone createdAt updatedAt
    }
  }
`;

export const createCharge = /* GraphQL */ `
  mutation CreateCharge($input: CreateChargeInput!) {
    createCharge(input: $input) {
      id buildingId unitId towerName unitNumber residentName
      type status description amount totalDue period dueDate createdAt
    }
  }
`;

export const generateMonthlyCharges = /* GraphQL */ `
  mutation GenerateMonthlyCharges($input: GenerateMonthlyChargesInput!) {
    generateMonthlyCharges(input: $input)
  }
`;

export const registerPayment = /* GraphQL */ `
  mutation RegisterPayment($input: RegisterPaymentInput!) {
    registerPayment(input: $input) {
      id buildingId unitId chargeId towerName unitNumber residentName
      amount method speiReference notes registeredBy createdAt
    }
  }
`;

export const applyLateFees = /* GraphQL */ `
  mutation ApplyLateFees($buildingId: ID!) {
    applyLateFees(buildingId: $buildingId)
  }
`;

// ─── Finance (resident) ──────────────────────────────────────

export const listUnitCharges = /* GraphQL */ `
  query ListUnitCharges($unitId: ID!, $limit: Int, $nextToken: String) {
    listUnitCharges(unitId: $unitId, limit: $limit, nextToken: $nextToken) {
      items {
        id buildingId unitId towerName unitNumber residentName
        type status description amount lateFee totalDue
        period dueDate paidAmount paidAt createdAt
      }
      nextToken
    }
  }
`;

export const listUnitPayments = /* GraphQL */ `
  query ListUnitPayments($unitId: ID!, $limit: Int, $nextToken: String) {
    listUnitPayments(unitId: $unitId, limit: $limit, nextToken: $nextToken) {
      items {
        id buildingId unitId chargeId towerName unitNumber residentName
        amount method speiReference notes registeredBy createdAt
      }
      nextToken
    }
  }
`;

export const getUnitBalance = /* GraphQL */ `
  query GetUnitBalance($buildingId: ID!, $unitId: ID!) {
    getUnitBalance(buildingId: $buildingId, unitId: $unitId) {
      unitId buildingId towerName unitNumber residentName
      balance speiReference lastPaymentAt updatedAt
    }
  }
`;

// ─── Operations (resident view) ──────────────────────────────

export const getOnDuty = /* GraphQL */ `
  query GetOnDuty($buildingId: ID!) {
    getOnDuty(buildingId: $buildingId) {
      id personName role phone startTime endTime
    }
  }
`;

export const listServiceSchedules = /* GraphQL */ `
  query ListServiceSchedules($buildingId: ID!) {
    listServiceSchedules(buildingId: $buildingId) {
      items { id title category days startTime endTime notes }
    }
  }
`;

export const listMaintenance = /* GraphQL */ `
  query ListMaintenance($buildingId: ID!) {
    listMaintenance(buildingId: $buildingId) {
      items { id title description area status scheduledDate scheduledTime }
    }
  }
`;

// ─── Subscriptions ────────────────────────────────────────────

export const onPackageRegistered = /* GraphQL */ `
  subscription OnPackageRegistered($buildingId: ID!) {
    onPackageRegistered(buildingId: $buildingId) {
      ${PACKAGE_FIELDS}
    }
  }
`;

export const onMyPackageUpdated = /* GraphQL */ `
  subscription OnMyPackageUpdated($residentId: ID!) {
    onMyPackageUpdated(residentId: $residentId) {
      ${PACKAGE_FIELDS}
    }
  }
`;

export const registerPushToken = /* GraphQL */ `
  mutation RegisterPushToken($residentId: ID!, $buildingId: ID!, $pushToken: String!) {
    registerPushToken(residentId: $residentId, buildingId: $buildingId, pushToken: $pushToken)
  }
`;

// ─── Visit passes (resident-issued QR) ─────────────────────────────────────
const VISIT_PASS_FIELDS = `
  id visitorName notes towerName unitNumber validFrom validUntil
  maxUses uses lastUsedAt status state passToken createdAt kind days startTime endTime
`;

export const listMyVisitPasses = /* GraphQL */ `
  query ListMyVisitPasses {
    listMyVisitPasses { items { ${VISIT_PASS_FIELDS} } }
  }
`;

export const createVisitPass = /* GraphQL */ `
  mutation CreateVisitPass($input: CreateVisitPassInput!) {
    createVisitPass(input: $input) { ${VISIT_PASS_FIELDS} }
  }
`;

export const cancelVisitPass = /* GraphQL */ `
  mutation CancelVisitPass($passId: ID!) {
    cancelVisitPass(passId: $passId) { id state status }
  }
`;

// Guard side
export const verifyVisitPass = /* GraphQL */ `
  query VerifyVisitPass($token: String!) {
    verifyVisitPass(token: $token) {
      ${VISIT_PASS_FIELDS} residentName
    }
  }
`;

// Group (event) pass: count people in with the same QR.
export const admitGroupPass = /* GraphQL */ `
  mutation AdmitGroupPass($token: String!, $guests: Int!, $guestName: String, $clientId: ID, $at: AWSDateTime) {
    admitGroupPass(token: $token, guests: $guests, guestName: $guestName, clientId: $clientId, at: $at) {
      ${VISIT_PASS_FIELDS} residentName
    }
  }
`;

export const listGroupPasses = /* GraphQL */ `
  query ListGroupPasses($buildingId: ID!) {
    listGroupPasses(buildingId: $buildingId) { ${VISIT_PASS_FIELDS} residentName }
  }
`;

export const redeemVisitPass = /* GraphQL */ `
  mutation RedeemVisitPass($token: String!, $clientId: ID, $at: AWSDateTime, $badgeToken: String) {
    redeemVisitPass(token: $token, clientId: $clientId, at: $at, badgeToken: $badgeToken) {
      id buildingId visitorName towerId towerName unitId unitNumber
      residentId status badgeToken checkInAt checkOutAt registeredBy residentNotified
    }
  }
`;

// ─── Resident profile ──────────────────────────────────────────────────────
export const getMyProfile = /* GraphQL */ `
  query GetMyProfile {
    getMyProfile {
      id buildingId buildingName towerId towerName unitId unitNumber fullName email phone
    }
  }
`;

// ─── Guard dashboard ───────────────────────────────────────────────────────
export const listActiveVisits = /* GraphQL */ `
  query ListActiveVisits($buildingId: ID!) {
    listActiveVisits(buildingId: $buildingId) {
      items { id visitorName towerName unitNumber checkInAt badgeToken }
    }
  }
`;

export const getBuilding = /* GraphQL */ `
  query GetBuilding($id: ID!) {
    getBuilding(id: $id) { id name address }
  }
`;

// ─── Payment receipts (resident uploads proof of transfer/deposit) ───
export const getReceiptUploadUrl = /* GraphQL */ `
  mutation GetReceiptUploadUrl($fileExtension: String!) {
    getReceiptUploadUrl(fileExtension: $fileExtension) { uploadUrl uploadKey }
  }
`;

export const createPaymentReceipt = /* GraphQL */ `
  mutation CreatePaymentReceipt($input: CreatePaymentReceiptInput!) {
    createPaymentReceipt(input: $input) {
      id amount paidDate method notes status reviewNote imageUrl createdAt
    }
  }
`;

export const listMyPaymentReceipts = /* GraphQL */ `
  query ListMyPaymentReceipts {
    listMyPaymentReceipts {
      items { id amount paidDate method notes status reviewNote reviewDetail appliedTo sentAmount reviewedAt paymentId imageUrl createdAt }
    }
  }
`;

// ─── Assemblies (digital assemblies & weighted voting) ───
const ASSEMBLY_FIELDS = `
  id title type status scheduledAt location description quorumRequired
  convokedAt openedAt closedAt
  agenda { id title description majority options { id label } }
  myVotes { itemId optionId } myAttendance
`;

export const listAssemblies = /* GraphQL */ `
  query ListAssemblies($buildingId: ID!) {
    listAssemblies(buildingId: $buildingId) { id title type status scheduledAt location agenda { id } }
  }
`;

export const getAssembly = /* GraphQL */ `
  query GetAssembly($buildingId: ID!, $id: ID!) {
    getAssembly(buildingId: $buildingId, id: $id) { ${ASSEMBLY_FIELDS} }
  }
`;

export const getAssemblyResults = /* GraphQL */ `
  query GetAssemblyResults($buildingId: ID!, $id: ID!) {
    getAssemblyResults(buildingId: $buildingId, id: $id) {
      weighting totalUnits presentUnits presentWeight quorumRequired quorumReached final
      items { itemId castUnits castWeight winnerOptionId winnerLabel decided options { optionId label votes weight pctOfCast } }
    }
  }
`;

export const castVote = /* GraphQL */ `
  mutation CastVote($input: CastVoteInput!) {
    castVote(input: $input) { itemId optionId }
  }
`;

export const checkInAssembly = /* GraphQL */ `
  mutation CheckInAssembly($assemblyId: ID!) {
    checkInAssembly(assemblyId: $assemblyId)
  }
`;

// ─── Residents without the app (manual notice, staff-created passes) ───
export const listPackagesToNotice = /* GraphQL */ `
  query ListPackagesToNotice($buildingId: ID!) {
    listPackagesToNotice(buildingId: $buildingId) {
      package { id unitId residentId residentName recipientName towerName unitNumber carrier createdAt noticeAt noticeVia }
      residentPhone daysWaiting reminder
    }
  }
`;

export const listForgottenPackages = /* GraphQL */ `
  query ListForgottenPackages($buildingId: ID!) {
    listForgottenPackages(buildingId: $buildingId) {
      package { id unitId residentId residentName recipientName towerName unitNumber carrier trackingNumber createdAt }
      daysWaiting stage reminderCount lastReminderAt residentPhone residentHasApp
    }
  }
`;

export const markPackageNoticed = /* GraphQL */ `
  mutation MarkPackageNoticed($buildingId: ID!, $packageIds: [ID!]!, $via: String!) {
    markPackageNoticed(buildingId: $buildingId, packageIds: $packageIds, via: $via)
  }
`;

export const listExpectedVisits = /* GraphQL */ `
  query ListExpectedVisits($buildingId: ID!) {
    listExpectedVisits(buildingId: $buildingId) {
      id visitorName residentName towerName unitNumber notes validFrom validUntil maxUses uses passToken createdByStaff kind state
      days startTime endTime
    }
  }
`;

// Guard: passes usable today/tomorrow, cached for offline validation.
export const listOfflinePasses = /* GraphQL */ `
  query ListOfflinePasses($buildingId: ID!) {
    listOfflinePasses(buildingId: $buildingId) {
      id visitorName residentName towerName unitNumber notes validFrom validUntil maxUses uses passToken createdByStaff kind state
      days startTime endTime status
    }
  }
`;

// ─── Asistente (Bedrock) ────────────────────────────────────────────────────
const ASSISTANT_REPLY = `
  conversationId
  remainingToday
  messages { role text createdAt action { id type summary status } }
`;

export const askAssistant = /* GraphQL */ `
  mutation AskAssistant($conversationId: ID, $message: String!) {
    askAssistant(conversationId: $conversationId, message: $message) { ${ASSISTANT_REPLY} }
  }
`;

export const resolveAssistantAction = /* GraphQL */ `
  mutation ResolveAssistantAction($conversationId: ID!, $actionId: ID!, $confirm: Boolean!) {
    resolveAssistantAction(conversationId: $conversationId, actionId: $actionId, confirm: $confirm) { ${ASSISTANT_REPLY} }
  }
`;

export const getAssistantConversation = /* GraphQL */ `
  query GetAssistantConversation($conversationId: ID!) {
    getAssistantConversation(conversationId: $conversationId) { ${ASSISTANT_REPLY} }
  }
`;

export const askAdminAssistant = /* GraphQL */ `
  mutation AskAdminAssistant($buildingId: ID!, $conversationId: ID, $message: String!) {
    askAdminAssistant(buildingId: $buildingId, conversationId: $conversationId, message: $message) { ${ASSISTANT_REPLY} }
  }
`;

export const resolveAdminAssistantAction = /* GraphQL */ `
  mutation ResolveAdminAssistantAction($buildingId: ID!, $conversationId: ID!, $actionId: ID!, $confirm: Boolean!) {
    resolveAdminAssistantAction(buildingId: $buildingId, conversationId: $conversationId, actionId: $actionId, confirm: $confirm) { ${ASSISTANT_REPLY} }
  }
`;

export const getAdminAssistantConversation = /* GraphQL */ `
  query GetAdminAssistantConversation($buildingId: ID!, $conversationId: ID!) {
    getAdminAssistantConversation(buildingId: $buildingId, conversationId: $conversationId) { ${ASSISTANT_REPLY} }
  }
`;

// ─── Clave del repartidor (the key a carrier asks for) ───────
const DELIVERY_KEY_FIELDS = /* GraphQL */ `
  id buildingId unitId carrier status key residentName requestedBy seenBy residentReachable createdAt expiresAt usedAt
`;

export const myDeliveryKeys = /* GraphQL */ `
  query MyDeliveryKeys { myDeliveryKeys { ${DELIVERY_KEY_FIELDS} } }
`;

export const saveDeliveryKey = /* GraphQL */ `
  mutation SaveDeliveryKey($carrier: String, $key: String!, $requestId: ID) {
    saveDeliveryKey(carrier: $carrier, key: $key, requestId: $requestId) { ${DELIVERY_KEY_FIELDS} }
  }
`;

export const answerDeliveryKey = /* GraphQL */ `
  mutation AnswerDeliveryKey($requestId: ID!, $answer: String!) {
    answerDeliveryKey(requestId: $requestId, answer: $answer) { id status }
  }
`;

export const deleteDeliveryKey = /* GraphQL */ `
  mutation DeleteDeliveryKey($id: ID!) { deleteDeliveryKey(id: $id) }
`;

export const requestDeliveryKey = /* GraphQL */ `
  mutation RequestDeliveryKey($buildingId: ID!, $unitId: ID!, $carrier: String!, $askNew: Boolean) {
    requestDeliveryKey(buildingId: $buildingId, unitId: $unitId, carrier: $carrier, askNew: $askNew) { ${DELIVERY_KEY_FIELDS} }
  }
`;

export const getDeliveryKey = /* GraphQL */ `
  query GetDeliveryKey($buildingId: ID!, $unitId: ID!, $id: ID!) {
    getDeliveryKey(buildingId: $buildingId, unitId: $unitId, id: $id) { ${DELIVERY_KEY_FIELDS} }
  }
`;

export const closeDeliveryKey = /* GraphQL */ `
  mutation CloseDeliveryKey($buildingId: ID!, $unitId: ID!, $id: ID!, $used: Boolean!) {
    closeDeliveryKey(buildingId: $buildingId, unitId: $unitId, id: $id, used: $used)
  }
`;
