# =============================================================================
# UrbantIA — Lambda Module
# =============================================================================
# Creates Lambda functions, IAM roles, and policies for all resolvers.
# Each function is bundled by esbuild and zipped by Terraform's archive_file.
# =============================================================================

locals {
  functions_dir = "${path.module}/../../../functions/dist"
  runtime       = "nodejs20.x"
  architecture  = "arm64" # Graviton — better price/performance
  timeout       = 15
  memory        = 256

  # Common environment variables for all Lambda functions
  common_env = merge(
    {
      TABLE_NAME                          = var.dynamodb_table_name
      BUCKET_NAME                         = var.s3_bucket_name
      AWS_NODEJS_CONNECTION_REUSE_ENABLED = "1"
    },
    var.notification_topic_arn != "" ? { NOTIFICATION_TOPIC_ARN = var.notification_topic_arn } : {},
    var.cognito_user_pool_id != "" ? { USER_POOL_ID = var.cognito_user_pool_id } : {}
  )

  # Function definitions: name → handler-specific overrides
  functions = {
    register-package = {
      description = "Registers a new package in the system"
    }
    confirm-pickup = {
      description = "Confirms package pickup with PIN verification"
    }
    get-upload-url = {
      description = "Generates presigned S3 upload URLs"
    }
    packages-resolver = {
      description = "Multi-resolver for package queries and dictation parsing"
    }
    admin-resolver = {
      description = "Multi-resolver for admin CRUD operations"
      # importUnits creates up to 20 apartments and their logins per call.
      timeout = 28
      memory  = 512
    }
    process-label = {
      description = "OCR label processing with AWS Textract"
    }
    amenities-resolver = {
      description = "Multi-resolver for amenities and reservations"
    }
    visitors-resolver = {
      description = "Multi-resolver for visitor check-in/out and the virtual badge"
    }
    reminder-handler = {
      description = "Daily EventBridge job that reminds residents of un-picked-up packages"
    }
    finance-resolver = {
      description = "Multi-resolver for finance: charges, payments, balances, SPEI references"
      # Generating a month creates one charge per apartment.
      timeout = 28
      memory  = 512
    }
    assemblies-resolver = {
      description = "Multi-resolver for digital assemblies: convocation, attendance, weighted voting"
    }
    operations-resolver = {
      description = "Multi-resolver for operations: service schedules, staff shifts, maintenance"
    }
    console-resolver = {
      description = "UrbantIA console: tenants, monthly usage, AWS cost, failures and support tickets"
      timeout     = 25
      memory      = 512
    }
    assistant-resolver = {
      description = "Resident assistant (Amazon Nova on Bedrock): building Q&A, live data tools, confirmed actions"
      # AppSync gives a Lambda resolver 30 s; a question can take several model
      # calls plus reading PDFs the first time.
      timeout = 28
      memory  = 1024
      # pdf.js (document text extraction) needs Node 22 (Promise.withResolvers).
      runtime = "nodejs22.x"
      env = {
        ASSISTANT_MODEL_ID          = "us.amazon.nova-2-lite-v1:0"
        ASSISTANT_DAILY_LIMIT       = "10"
        ASSISTANT_ADMIN_DAILY_LIMIT = "20"
        FUNCTION_PREFIX             = "${var.project}-${var.environment}"
      }
    }
    alexa-skill = {
      description = "Alexa skill (es-MX): packages, balance and amenity bookings by voice"
      timeout     = 8 # Alexa gives up after 8 s
      memory      = 512
      runtime     = "nodejs22.x"
      env = {
        FUNCTION_PREFIX = "${var.project}-${var.environment}"
        ALEXA_CLIENT_ID = var.alexa_client_id
        ALEXA_SKILL_ID  = var.alexa_skill_id
      }
    }
  }
}

# -----------------------------------------------------------------------------
# ZIP Archives (built by esbuild → dist/<function>/index.mjs)
# -----------------------------------------------------------------------------
data "archive_file" "lambda" {
  for_each = local.functions

  type        = "zip"
  source_dir  = "${local.functions_dir}/${each.key}"
  output_path = "${local.functions_dir}/${each.key}.zip"
}

# -----------------------------------------------------------------------------
# IAM Role (shared by all functions — same permissions needed)
# -----------------------------------------------------------------------------
resource "aws_iam_role" "lambda" {
  name = "${var.project}-${var.environment}-lambda-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "lambda.amazonaws.com"
        }
      }
    ]
  })
}

# CloudWatch Logs
resource "aws_iam_role_policy_attachment" "lambda_logs" {
  role       = aws_iam_role.lambda.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# DynamoDB access
resource "aws_iam_role_policy" "dynamodb" {
  name = "${var.project}-${var.environment}-lambda-dynamodb"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:BatchGetItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:TransactWriteItems",
          "dynamodb:TransactGetItems",
        ]
        Resource = [
          var.dynamodb_table_arn,
          "${var.dynamodb_table_arn}/index/*",
        ]
      }
    ]
  })
}

# S3 access (for presigned URL generation + Textract source)
resource "aws_iam_role_policy" "s3" {
  name = "${var.project}-${var.environment}-lambda-s3"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
        ]
        Resource = "${var.s3_bucket_arn}/*"
      }
    ]
  })
}

# Rekognition access (for OCR label processing — Textract is not enabled on
# this account, Rekognition DetectText reads label text just as well)
resource "aws_iam_role_policy" "ocr" {
  name = "${var.project}-${var.environment}-lambda-ocr"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "rekognition:DetectText",
        ]
        Resource = "*"
      }
    ]
  })
}

# Bedrock access — Claude Haiku 4.5 interprets the guard's package dictation
# (packages-resolver: parsePackageDictation). The "us." cross-region inference
# profile may route to us-east-1, us-east-2 or us-west-2, so the foundation
# model ARN is allowed in any region.
resource "aws_iam_role_policy" "bedrock" {
  name = "${var.project}-${var.environment}-lambda-bedrock"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["bedrock:InvokeModel"]
        Resource = [
          "arn:aws:bedrock:*:*:inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0",
          "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0",
          # Resident assistant (Amazon Nova): Lite by default, 2 Lite as an option.
          "arn:aws:bedrock:*:*:inference-profile/us.amazon.nova-lite-v1:0",
          "arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0",
          "arn:aws:bedrock:*:*:inference-profile/us.amazon.nova-2-lite-v1:0",
          "arn:aws:bedrock:*::foundation-model/amazon.nova-2-lite-v1:0",
        ]
      }
    ]
  })
}

# The UrbantIA console reads the month's AWS bill (consoleAwsBill, cached 12 h).
resource "aws_iam_role_policy" "cost_explorer" {
  name = "${var.project}-${var.environment}-lambda-cost-explorer"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ce:GetCostAndUsage"]
        Resource = "*"
      }
    ]
  })
}

# The assistant calls the other resolvers with the resident's identity, so it
# inherits their authorization instead of re-implementing it.
resource "aws_iam_role_policy" "invoke_resolvers" {
  name = "${var.project}-${var.environment}-lambda-invoke-resolvers"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = "arn:aws:lambda:*:*:function:${var.project}-${var.environment}-*"
      }
    ]
  })
}

# Cognito admin access (for provisioning resident/guard logins from the panel)
resource "aws_iam_role_policy" "cognito" {
  name = "${var.project}-${var.environment}-lambda-cognito"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminAddUserToGroup",
          "cognito-idp:AdminListGroupsForUser",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminDeleteUser",
          "cognito-idp:AdminUpdateUserAttributes",
          "cognito-idp:ListUsersInGroup",
          "cognito-idp:ListUsers",
        ]
        Resource = var.cognito_user_pool_arn
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# Lambda Functions
# -----------------------------------------------------------------------------
resource "aws_lambda_function" "resolvers" {
  for_each = local.functions

  function_name = "${var.project}-${var.environment}-${each.key}"
  description   = each.value.description
  role          = aws_iam_role.lambda.arn
  handler       = "index.handler"
  runtime       = try(each.value.runtime, local.runtime)
  architectures = [local.architecture]
  timeout       = try(each.value.timeout, local.timeout)
  memory_size   = try(each.value.memory, local.memory)

  filename         = data.archive_file.lambda[each.key].output_path
  source_code_hash = data.archive_file.lambda[each.key].output_base64sha256

  environment {
    variables = merge(local.common_env, try(each.value.env, {}))
  }

  tags = {
    Name     = "${var.project}-${var.environment}-${each.key}"
    Function = each.key
  }
}

# -----------------------------------------------------------------------------
# Lambda Permission — Allow AppSync to invoke each function
# -----------------------------------------------------------------------------
resource "aws_lambda_permission" "appsync" {
  for_each = { for k, v in local.functions : k => v if k != "alexa-skill" }

  statement_id  = "AllowAppSyncInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.resolvers[each.key].function_name
  principal     = "appsync.amazonaws.com"
  source_arn    = "${var.appsync_api_arn}/*"
}

# -----------------------------------------------------------------------------
# Alexa — only our skill may invoke its function (created once the skill exists)
# -----------------------------------------------------------------------------
resource "aws_lambda_permission" "alexa" {
  count = var.alexa_skill_id != "" ? 1 : 0

  statement_id       = "AllowAlexaSkill"
  action             = "lambda:InvokeFunction"
  function_name      = aws_lambda_function.resolvers["alexa-skill"].function_name
  principal          = "alexa-appkit.amazon.com"
  event_source_token = var.alexa_skill_id
}
