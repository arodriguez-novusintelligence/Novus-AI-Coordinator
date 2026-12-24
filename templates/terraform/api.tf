variable "lambda_reserve" {
  type = number
  validation {
    condition     = contains([0, 1], var.lambda_reserve)
    error_message = "Reserva DEV fuera del límite."
  }
}
variable "artifact_sha256" { type = string }
resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/lambda/${local.name}"
  retention_in_days = 7
}
resource "aws_lambda_function" "api" {
  function_name                  = local.name
  runtime                        = "nodejs22.x"
  handler                        = "index.handler"
  role                           = "arn:aws:iam::${var.account}:role/${local.name}-runtime"
  filename                       = "api.zip"
  source_code_hash               = var.artifact_sha256
  timeout                        = 10
  reserved_concurrent_executions = var.lambda_reserve
  memory_size                    = 128
  depends_on                     = [aws_cloudwatch_log_group.api]
}
resource "aws_apigatewayv2_api" "api" {
  name          = local.name
  protocol_type = "HTTP"
}
resource "aws_apigatewayv2_authorizer" "jwt" {
  api_id           = aws_apigatewayv2_api.api.id
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  name             = local.name
  jwt_configuration {
    audience = [aws_cognito_user_pool_client.web.id]
    issuer   = "https://${aws_cognito_user_pool.app.endpoint}"
  }
}
resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.api.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}
resource "aws_apigatewayv2_route" "health" {
  api_id             = aws_apigatewayv2_api.api.id
  route_key          = "GET /api/health"
  target             = "integrations/${aws_apigatewayv2_integration.api.id}"
  authorization_type = "NONE"
}
resource "aws_apigatewayv2_route" "me" {
  api_id               = aws_apigatewayv2_api.api.id
  route_key            = "GET /api/me"
  authorization_scopes = ["app/read"]
  target               = "integrations/${aws_apigatewayv2_integration.api.id}"
  authorization_type   = "JWT"
  authorizer_id        = aws_apigatewayv2_authorizer.jwt.id
}
resource "aws_apigatewayv2_stage" "dev" {
  api_id = aws_apigatewayv2_api.api.id
  name   = "$default"
  default_route_settings {
    throttling_rate_limit  = 1
    throttling_burst_limit = 2
  }
  auto_deploy = true
}
resource "aws_lambda_permission" "api" {
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.api.execution_arn}/$default/GET/api/*"
}
