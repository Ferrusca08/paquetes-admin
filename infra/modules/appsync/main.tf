# =============================================================================
# UrbantIA — AppSync Module
# =============================================================================
# Creates the GraphQL API with Cognito User Pool authentication.
# Phase 1: Schema + NONE data source.
# Phase 2: Lambda data sources + resolvers for all operations.
# =============================================================================

# -----------------------------------------------------------------------------
# GraphQL API
# -----------------------------------------------------------------------------
resource "aws_appsync_graphql_api" "main" {
  name                = "${var.project}-${var.environment}-api"
  authentication_type = "AMAZON_COGNITO_USER_POOLS"

  user_pool_config {
    user_pool_id   = var.cognito_user_pool_id
    default_action = "ALLOW"
    aws_region     = var.aws_region
  }

  # Secondary auth for the public visitor badge page (getVisitBadge @aws_api_key).
  additional_authentication_provider {
    authentication_type = "API_KEY"
  }

  schema = var.schema

  # Enable CloudWatch logging for debugging
  log_config {
    cloudwatch_logs_role_arn = aws_iam_role.appsync_logs.arn
    field_log_level          = "ERROR"
    # Verbose logs would keep the arguments of failed calls (pickup codes, carrier keys).
    exclude_verbose_content = true
  }

  tags = {
    Name = "${var.project}-${var.environment}-api"
  }
}

# -----------------------------------------------------------------------------
# API Key — public access for the visitor badge web page (getVisitBadge)
# -----------------------------------------------------------------------------
resource "aws_appsync_api_key" "public" {
  api_id      = aws_appsync_graphql_api.main.id
  description = "Public key for the visitor virtual badge page"
  # AppSync caps API key lifetime at 365 days; Terraform rotates on apply after expiry.
  expires = timeadd(timestamp(), "8760h")

  lifecycle {
    # Avoid a new key on every apply just because `timestamp()` moved.
    ignore_changes = [expires]
  }
}

# -----------------------------------------------------------------------------
# NONE Data Source (for local resolvers / subscriptions)
# -----------------------------------------------------------------------------
resource "aws_appsync_datasource" "none" {
  api_id      = aws_appsync_graphql_api.main.id
  name        = "NoneDataSource"
  type        = "NONE"
  description = "Placeholder data source for local resolvers and subscriptions"
}

# -----------------------------------------------------------------------------
# IAM Role — AppSync assumes this to invoke Lambda functions
# -----------------------------------------------------------------------------
resource "aws_iam_role" "appsync_lambda" {
  count = length(var.lambda_function_arns) > 0 ? 1 : 0
  name  = "${var.project}-${var.environment}-appsync-lambda"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "appsync.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "appsync_lambda_invoke" {
  count = length(var.lambda_function_arns) > 0 ? 1 : 0
  name  = "${var.project}-${var.environment}-appsync-lambda-invoke"
  role  = aws_iam_role.appsync_lambda[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = values(var.lambda_function_arns)
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# Lambda Data Sources
# -----------------------------------------------------------------------------
resource "aws_appsync_datasource" "lambda" {
  for_each = var.lambda_function_arns

  api_id           = aws_appsync_graphql_api.main.id
  name             = replace(each.key, "-", "_")
  type             = "AWS_LAMBDA"
  description      = "Lambda data source: ${each.key}"
  service_role_arn = aws_iam_role.appsync_lambda[0].arn

  lambda_config {
    function_arn = each.value
  }
}

# -----------------------------------------------------------------------------
# Resolvers — Mutations (dedicated Lambdas)
# -----------------------------------------------------------------------------
resource "aws_appsync_resolver" "register_package" {
  count = contains(keys(var.lambda_function_arns), "register-package") ? 1 : 0

  api_id      = aws_appsync_graphql_api.main.id
  type        = "Mutation"
  field       = "registerPackage"
  data_source = aws_appsync_datasource.lambda["register-package"].name
}

resource "aws_appsync_resolver" "confirm_pickup" {
  count = contains(keys(var.lambda_function_arns), "confirm-pickup") ? 1 : 0

  api_id      = aws_appsync_graphql_api.main.id
  type        = "Mutation"
  field       = "confirmPickup"
  data_source = aws_appsync_datasource.lambda["confirm-pickup"].name
}

resource "aws_appsync_resolver" "get_upload_url" {
  count = contains(keys(var.lambda_function_arns), "get-upload-url") ? 1 : 0

  api_id      = aws_appsync_graphql_api.main.id
  type        = "Mutation"
  field       = "getUploadUrl"
  data_source = aws_appsync_datasource.lambda["get-upload-url"].name
}

# -----------------------------------------------------------------------------
# Resolvers — Packages multi-resolver
# -----------------------------------------------------------------------------
locals {
  packages_resolver_fields = {
    # Queries
    "Query-getPackage"                  = { type = "Query", field = "getPackage" }
    "Query-listPackagesByStatus"        = { type = "Query", field = "listPackagesByStatus" }
    "Query-listMyPackages"              = { type = "Query", field = "listMyPackages" }
    "Query-verifyPickupCode"            = { type = "Query", field = "verifyPickupCode" }
    "Query-findUnitPendingPackages"     = { type = "Query", field = "findUnitPendingPackages" }
    "Query-findUnitDeliveredPackages"   = { type = "Query", field = "findUnitDeliveredPackages" }
    "Query-searchDeliveredPackages"     = { type = "Query", field = "searchDeliveredPackages" }
    "Query-getPackagePickupShare"       = { type = "Query", field = "getPackagePickupShare" } # public (API key)
    "Query-verifyPackagePickupShare"    = { type = "Query", field = "verifyPackagePickupShare" }
    "Mutation-sharePackagePickup"       = { type = "Mutation", field = "sharePackagePickup" }
    "Mutation-revokePackagePickupShare" = { type = "Mutation", field = "revokePackagePickupShare" }
    "Query-pendingPickupSnapshot"       = { type = "Query", field = "pendingPickupSnapshot" }
    "Query-listPackagesToNotice"        = { type = "Query", field = "listPackagesToNotice" }
    "Query-listForgottenPackages"       = { type = "Query", field = "listForgottenPackages" }
    "Mutation-markPackageNoticed"       = { type = "Mutation", field = "markPackageNoticed" }
    # The key a carrier asks for before handing a package over
    "Query-myDeliveryKeys"        = { type = "Query", field = "myDeliveryKeys" }
    "Query-getDeliveryKey"        = { type = "Query", field = "getDeliveryKey" }
    "Mutation-saveDeliveryKey"    = { type = "Mutation", field = "saveDeliveryKey" }
    "Mutation-answerDeliveryKey"  = { type = "Mutation", field = "answerDeliveryKey" }
    "Mutation-deleteDeliveryKey"  = { type = "Mutation", field = "deleteDeliveryKey" }
    "Mutation-requestDeliveryKey" = { type = "Mutation", field = "requestDeliveryKey" }
    "Mutation-closeDeliveryKey"   = { type = "Mutation", field = "closeDeliveryKey" }
    # Mutations
    "Mutation-parsePackageDictation" = { type = "Mutation", field = "parsePackageDictation" }
  }

  admin_resolver_fields = {
    # Queries
    "Query-getBuilding"     = { type = "Query", field = "getBuilding" }
    "Query-getMyProfile"    = { type = "Query", field = "getMyProfile" }
    "Query-listBuildings"   = { type = "Query", field = "listBuildings" }
    "Query-listTowers"      = { type = "Query", field = "listTowers" }
    "Query-listUnits"       = { type = "Query", field = "listUnits" }
    "Query-listResidents"   = { type = "Query", field = "listResidents" }
    "Query-searchResidents" = { type = "Query", field = "searchResidents" }
    # Mutations
    "Mutation-createBuilding"  = { type = "Mutation", field = "createBuilding" }
    "Mutation-updateBuilding"  = { type = "Mutation", field = "updateBuilding" }
    "Mutation-deleteBuilding"  = { type = "Mutation", field = "deleteBuilding" }
    "Mutation-setBuildingPlan" = { type = "Mutation", field = "setBuildingPlan" }
    # Moving a condominium in from another system (UrbantIA console)
    "Mutation-importUnits"            = { type = "Mutation", field = "importUnits" }
    "Mutation-sendPendingInvitations" = { type = "Mutation", field = "sendPendingInvitations" }
    "Mutation-createTower"            = { type = "Mutation", field = "createTower" }
    "Mutation-deleteTower"            = { type = "Mutation", field = "deleteTower" }
    "Mutation-createUnit"             = { type = "Mutation", field = "createUnit" }
    "Mutation-deleteUnit"             = { type = "Mutation", field = "deleteUnit" }
    "Mutation-createResident"         = { type = "Mutation", field = "createResident" }
    "Mutation-updateResident"         = { type = "Mutation", field = "updateResident" }
    "Mutation-deleteResident"         = { type = "Mutation", field = "deleteResident" }
    "Mutation-resendInvitation"       = { type = "Mutation", field = "resendInvitation" }
    "Mutation-registerPushToken"      = { type = "Mutation", field = "registerPushToken" }
    # Guards (Cognito-only staff users)
    "Query-listGuards"               = { type = "Query", field = "listGuards" }
    "Query-listGuardNames"           = { type = "Query", field = "listGuardNames" }
    "Query-listMyHousehold"          = { type = "Query", field = "listMyHousehold" }
    "Mutation-addHouseholdMember"    = { type = "Mutation", field = "addHouseholdMember" }
    "Mutation-removeHouseholdMember" = { type = "Mutation", field = "removeHouseholdMember" }
    "Mutation-deleteMyAccount"       = { type = "Mutation", field = "deleteMyAccount" }
    "Mutation-createGuard"           = { type = "Mutation", field = "createGuard" }
    "Mutation-deleteGuard"           = { type = "Mutation", field = "deleteGuard" }
    # Building administrators (memberships)
    "Query-listBuildingAdmins"     = { type = "Query", field = "listBuildingAdmins" }
    "Mutation-addBuildingAdmin"    = { type = "Mutation", field = "addBuildingAdmin" }
    "Mutation-removeBuildingAdmin" = { type = "Mutation", field = "removeBuildingAdmin" }
    # Community: announcements / reports / documents
    "Query-listAnnouncements"     = { type = "Query", field = "listAnnouncements" }
    "Query-listReports"           = { type = "Query", field = "listReports" }
    "Query-listMyReports"         = { type = "Query", field = "listMyReports" }
    "Query-listDocuments"         = { type = "Query", field = "listDocuments" }
    "Query-getDocumentUrl"        = { type = "Query", field = "getDocumentUrl" }
    "Mutation-createAnnouncement" = { type = "Mutation", field = "createAnnouncement" }
    "Mutation-deleteAnnouncement" = { type = "Mutation", field = "deleteAnnouncement" }
    "Mutation-createReport"       = { type = "Mutation", field = "createReport" }
    "Mutation-getReportUploadUrl" = { type = "Mutation", field = "getReportUploadUrl" }
    "Mutation-setReportStatus"    = { type = "Mutation", field = "setReportStatus" }
    "Mutation-createDocument"     = { type = "Mutation", field = "createDocument" }
    "Mutation-deleteDocument"     = { type = "Mutation", field = "deleteDocument" }
  }
}

resource "aws_appsync_resolver" "packages" {
  for_each = contains(keys(var.lambda_function_arns), "packages-resolver") ? local.packages_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["packages-resolver"].name
}

resource "aws_appsync_resolver" "admin" {
  for_each = contains(keys(var.lambda_function_arns), "admin-resolver") ? local.admin_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["admin-resolver"].name
}

# -----------------------------------------------------------------------------
# Resolvers — Amenities multi-resolver
# -----------------------------------------------------------------------------
locals {
  amenities_resolver_fields = {
    # Queries
    "Query-listAmenities"          = { type = "Query", field = "listAmenities" }
    "Query-getAmenityAvailability" = { type = "Query", field = "getAmenityAvailability" }
    "Query-listMyReservations"     = { type = "Query", field = "listMyReservations" }
    "Query-myReservationPayments"  = { type = "Query", field = "myReservationPayments" }
    "Query-listReservations"       = { type = "Query", field = "listReservations" }
    # Mutations
    "Mutation-createAmenity"     = { type = "Mutation", field = "createAmenity" }
    "Mutation-updateAmenity"     = { type = "Mutation", field = "updateAmenity" }
    "Mutation-setAmenityStatus"  = { type = "Mutation", field = "setAmenityStatus" }
    "Mutation-deleteAmenity"     = { type = "Mutation", field = "deleteAmenity" }
    "Mutation-createReservation" = { type = "Mutation", field = "createReservation" }
    "Mutation-cancelReservation" = { type = "Mutation", field = "cancelReservation" }
    # Payment of a booking
    "Mutation-getReservationReceiptUploadUrl" = { type = "Mutation", field = "getReservationReceiptUploadUrl" }
    "Mutation-sendReservationReceipt"         = { type = "Mutation", field = "sendReservationReceipt" }
    "Mutation-reviewReservationPayment"       = { type = "Mutation", field = "reviewReservationPayment" }
  }
}

resource "aws_appsync_resolver" "amenities" {
  for_each = contains(keys(var.lambda_function_arns), "amenities-resolver") ? local.amenities_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["amenities-resolver"].name
}

# -----------------------------------------------------------------------------
# Resolvers — Visitors multi-resolver
# -----------------------------------------------------------------------------
locals {
  visitors_resolver_fields = {
    # Queries
    "Query-listActiveVisits"   = { type = "Query", field = "listActiveVisits" }
    "Query-listExpectedVisits" = { type = "Query", field = "listExpectedVisits" }
    "Query-listOfflinePasses"  = { type = "Query", field = "listOfflinePasses" }
    "Query-getVisitBadge"      = { type = "Query", field = "getVisitBadge" } # public (API key)
    "Query-listMyVisitPasses"  = { type = "Query", field = "listMyVisitPasses" }
    "Query-getVisitPass"       = { type = "Query", field = "getVisitPass" } # public (API key)
    "Query-verifyVisitPass"    = { type = "Query", field = "verifyVisitPass" }
    "Query-listGroupPasses"    = { type = "Query", field = "listGroupPasses" }
    # Mutations
    "Mutation-checkInVisit"    = { type = "Mutation", field = "checkInVisit" }
    "Mutation-checkOutVisit"   = { type = "Mutation", field = "checkOutVisit" }
    "Mutation-redeemVisitPass" = { type = "Mutation", field = "redeemVisitPass" }
    "Mutation-admitGroupPass"  = { type = "Mutation", field = "admitGroupPass" }
    "Mutation-createVisitPass" = { type = "Mutation", field = "createVisitPass" }
    "Mutation-cancelVisitPass" = { type = "Mutation", field = "cancelVisitPass" }
  }
}

resource "aws_appsync_resolver" "visitors" {
  for_each = contains(keys(var.lambda_function_arns), "visitors-resolver") ? local.visitors_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["visitors-resolver"].name
}

# -----------------------------------------------------------------------------
# Resolvers — Finance multi-resolver
# -----------------------------------------------------------------------------
locals {
  finance_resolver_fields = {
    # Queries
    "Query-getFinanceConfig"      = { type = "Query", field = "getFinanceConfig" }
    "Query-listCharges"           = { type = "Query", field = "listCharges" }
    "Query-listUnitCharges"       = { type = "Query", field = "listUnitCharges" }
    "Query-listPayments"          = { type = "Query", field = "listPayments" }
    "Query-listUnitPayments"      = { type = "Query", field = "listUnitPayments" }
    "Query-getUnitBalance"        = { type = "Query", field = "getUnitBalance" }
    "Query-listBalances"          = { type = "Query", field = "listBalances" }
    "Query-getFinanceSummary"     = { type = "Query", field = "getFinanceSummary" }
    "Query-listMyPaymentReceipts" = { type = "Query", field = "listMyPaymentReceipts" }
    "Query-listPaymentReceipts"   = { type = "Query", field = "listPaymentReceipts" }
    # Mutations
    "Mutation-setFinanceConfig"       = { type = "Mutation", field = "setFinanceConfig" }
    "Mutation-createCharge"           = { type = "Mutation", field = "createCharge" }
    "Mutation-generateMonthlyCharges" = { type = "Mutation", field = "generateMonthlyCharges" }
    "Mutation-registerPayment"        = { type = "Mutation", field = "registerPayment" }
    "Mutation-applyLateFees"          = { type = "Mutation", field = "applyLateFees" }
    "Mutation-getReceiptUploadUrl"    = { type = "Mutation", field = "getReceiptUploadUrl" }
    "Mutation-createPaymentReceipt"   = { type = "Mutation", field = "createPaymentReceipt" }
    "Mutation-reviewPaymentReceipt"   = { type = "Mutation", field = "reviewPaymentReceipt" }
    "Mutation-setChargeStatus"        = { type = "Mutation", field = "setChargeStatus" }
    "Mutation-setUnitFees"            = { type = "Mutation", field = "setUnitFees" }
  }
}

resource "aws_appsync_resolver" "finance" {
  for_each = contains(keys(var.lambda_function_arns), "finance-resolver") ? local.finance_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["finance-resolver"].name
}

locals {
  operations_resolver_fields = {
    "Query-listServiceSchedules"     = { type = "Query", field = "listServiceSchedules" }
    "Query-listShifts"               = { type = "Query", field = "listShifts" }
    "Query-getOnDuty"                = { type = "Query", field = "getOnDuty" }
    "Query-listMaintenance"          = { type = "Query", field = "listMaintenance" }
    "Mutation-saveServiceSchedule"   = { type = "Mutation", field = "saveServiceSchedule" }
    "Mutation-deleteServiceSchedule" = { type = "Mutation", field = "deleteServiceSchedule" }
    "Mutation-saveShift"             = { type = "Mutation", field = "saveShift" }
    "Mutation-deleteShift"           = { type = "Mutation", field = "deleteShift" }
    "Mutation-saveMaintenance"       = { type = "Mutation", field = "saveMaintenance" }
    "Mutation-setMaintenanceStatus"  = { type = "Mutation", field = "setMaintenanceStatus" }
    "Mutation-deleteMaintenance"     = { type = "Mutation", field = "deleteMaintenance" }
  }
}

resource "aws_appsync_resolver" "operations" {
  for_each = contains(keys(var.lambda_function_arns), "operations-resolver") ? local.operations_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["operations-resolver"].name
}

# -----------------------------------------------------------------------------
# Resolvers — Resident assistant (Amazon Nova)
# -----------------------------------------------------------------------------
locals {
  assistant_resolver_fields = {
    "Mutation-askAssistant"                = { type = "Mutation", field = "askAssistant" }
    "Mutation-resolveAssistantAction"      = { type = "Mutation", field = "resolveAssistantAction" }
    "Mutation-setAssistantFaq"             = { type = "Mutation", field = "setAssistantFaq" }
    "Query-getAssistantConversation"       = { type = "Query", field = "getAssistantConversation" }
    "Query-getAssistantFaq"                = { type = "Query", field = "getAssistantFaq" }
    "Query-listAssistantGaps"              = { type = "Query", field = "listAssistantGaps" }
    "Mutation-askAdminAssistant"           = { type = "Mutation", field = "askAdminAssistant" }
    "Mutation-resolveAdminAssistantAction" = { type = "Mutation", field = "resolveAdminAssistantAction" }
    "Query-getAdminAssistantConversation"  = { type = "Query", field = "getAdminAssistantConversation" }
  }
}

resource "aws_appsync_resolver" "assistant" {
  for_each = contains(keys(var.lambda_function_arns), "assistant-resolver") ? local.assistant_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["assistant-resolver"].name
}

locals {
  console_resolver_fields = {
    "Query-consoleOverview"           = { type = "Query", field = "consoleOverview" }
    "Query-consoleTenant"             = { type = "Query", field = "consoleTenant" }
    "Query-listTenantErrors"          = { type = "Query", field = "listTenantErrors" }
    "Query-consoleAwsBill"            = { type = "Query", field = "consoleAwsBill" }
    "Query-listAllSupportTickets"     = { type = "Query", field = "listAllSupportTickets" }
    "Query-listSupportTickets"        = { type = "Query", field = "listSupportTickets" }
    "Mutation-setTenantInfo"          = { type = "Mutation", field = "setTenantInfo" }
    "Mutation-setSupportTicketStatus" = { type = "Mutation", field = "setSupportTicketStatus" }
    "Mutation-createSupportTicket"    = { type = "Mutation", field = "createSupportTicket" }
    "Mutation-replySupportTicket"     = { type = "Mutation", field = "replySupportTicket" }
    "Mutation-reportClientError"      = { type = "Mutation", field = "reportClientError" }
  }
}

resource "aws_appsync_resolver" "console" {
  for_each = contains(keys(var.lambda_function_arns), "console-resolver") ? local.console_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["console-resolver"].name
}

# -----------------------------------------------------------------------------
# Resolvers — Subscriptions (NONE data source, local resolvers)
# -----------------------------------------------------------------------------
locals {
  subscription_fields = {
    "onPackageRegistered" = { field = "onPackageRegistered" }
    "onPackagePickedUp"   = { field = "onPackagePickedUp" }
    "onMyPackageUpdated"  = { field = "onMyPackageUpdated" }
  }
}

# Subscriptions go through packages-resolver when the client subscribes, so a
# user can only listen to their own building (staff) or their own packages
# (resident). Without it anyone signed in could follow any building live.
resource "aws_appsync_resolver" "subscriptions" {
  for_each = contains(keys(var.lambda_function_arns), "packages-resolver") ? local.subscription_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = "Subscription"
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["packages-resolver"].name
}

# -----------------------------------------------------------------------------
# Resolver — processLabel (AWS Textract OCR)
# -----------------------------------------------------------------------------
resource "aws_appsync_resolver" "process_label" {
  count = contains(keys(var.lambda_function_arns), "process-label") ? 1 : 0

  api_id      = aws_appsync_graphql_api.main.id
  type        = "Mutation"
  field       = "processLabel"
  data_source = aws_appsync_datasource.lambda["process-label"].name
}

# Fallback resolver for processLabel if Lambda not yet wired
resource "aws_appsync_resolver" "process_label_placeholder" {
  count = contains(keys(var.lambda_function_arns), "process-label") ? 0 : 1

  api_id      = aws_appsync_graphql_api.main.id
  type        = "Mutation"
  field       = "processLabel"
  data_source = aws_appsync_datasource.none.name

  request_template = <<-EOF
    {
      "version": "2017-02-28",
      "payload": {
        "suggestedName": null,
        "suggestedTrackingNumber": null,
        "suggestedCarrier": null,
        "rawText": "OCR not yet implemented",
        "confidence": 0
      }
    }
  EOF

  response_template = "$util.toJson($context.result)"
}

# -----------------------------------------------------------------------------
# IAM Role for AppSync CloudWatch Logging
# -----------------------------------------------------------------------------
resource "aws_iam_role" "appsync_logs" {
  name = "${var.project}-${var.environment}-appsync-logs"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "appsync.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "appsync_logs" {
  role       = aws_iam_role.appsync_logs.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSAppSyncPushToCloudWatchLogs"
}


# -----------------------------------------------------------------------------
# Resolvers — Assemblies multi-resolver
# -----------------------------------------------------------------------------
locals {
  assemblies_resolver_fields = {
    "Query-listAssemblies"       = { type = "Query", field = "listAssemblies" }
    "Query-getAssembly"          = { type = "Query", field = "getAssembly" }
    "Query-getAssemblyResults"   = { type = "Query", field = "getAssemblyResults" }
    "Query-listUnitOwnership"    = { type = "Query", field = "listUnitOwnership" }
    "Mutation-createAssembly"    = { type = "Mutation", field = "createAssembly" }
    "Mutation-updateAssembly"    = { type = "Mutation", field = "updateAssembly" }
    "Mutation-deleteAssembly"    = { type = "Mutation", field = "deleteAssembly" }
    "Mutation-setAssemblyStatus" = { type = "Mutation", field = "setAssemblyStatus" }
    "Mutation-castVote"          = { type = "Mutation", field = "castVote" }
    "Mutation-checkInAssembly"   = { type = "Mutation", field = "checkInAssembly" }
    "Mutation-recordVote"        = { type = "Mutation", field = "recordVote" }
    "Mutation-markAttendance"    = { type = "Mutation", field = "markAttendance" }
    "Mutation-setUnitOwnership"  = { type = "Mutation", field = "setUnitOwnership" }
  }
}

resource "aws_appsync_resolver" "assemblies" {
  for_each = contains(keys(var.lambda_function_arns), "assemblies-resolver") ? local.assemblies_resolver_fields : {}

  api_id      = aws_appsync_graphql_api.main.id
  type        = each.value.type
  field       = each.value.field
  data_source = aws_appsync_datasource.lambda["assemblies-resolver"].name
}
