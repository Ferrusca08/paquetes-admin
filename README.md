# UrbantIA 🏢

**Plataforma inteligente de gestión residencial.**

Centraliza el flujo completo: **recepción de paquetes → notificación inmediata → retiro verificado**, amenidades, visitas y comunidad.

## Stack

| Capa | Tecnología |
|------|-----------|
| Mobile | React Native + Expo SDK 54 (TypeScript), Expo Router |
| API | AWS AppSync (GraphQL) |
| Auth | Amazon Cognito User Pools (guardias, residentes, admins) |
| Data | Amazon DynamoDB (single-table design) |
| OCR | Amazon Rekognition |
| Storage | Amazon S3 (URLs prefirmadas) |
| Push | Amazon SNS + Expo Push |
| Events | Amazon EventBridge |
| IaC | Terraform (módulos separados) |
| Client SDK | AWS Amplify (Auth + API) |

## Estructura

```
urbantia/
├── infra/          # Terraform — infraestructura como código
├── functions/      # Lambdas (TypeScript)
├── mobile/         # Expo App (TypeScript)
└── schema/         # GraphQL schema (fuente de verdad)
```

## Fases de desarrollo

- **Fase 1** ✅ Infra base: Cognito, DynamoDB, S3, AppSync skeleton
- **Fase 2** ✅ Schema GraphQL + resolvers Lambda + registerPackage + confirmPickup
- **Fase 3** ✅ Rekognition OCR + S3 presigned URLs + CI/CD GitHub Actions (OIDC)
- **Fase 4** ✅ App Expo: login, flujo guardia (listar/registrar/retirar), flujo residente (mis paquetes + código)
- **Fase 5** ✅ Notificaciones: SNS push + Expo Push
- **Fase 6** ✅ Amenidades: reservas con slots, counter atómico
- **Fase 7** ✅ Visitas: check-in/out, badge virtual, OCR de identificación
- **Fase 8** ✅ Comunidad: anuncios, reportes, documentos

## Setup

```bash
# Terraform
cd infra
cp terraform.tfvars.example terraform.tfvars  # Edita con tus valores
terraform init
terraform plan -var-file=environments/dev.tfvars
terraform apply -var-file=environments/dev.tfvars
```

## Licencia

Privado — Todos los derechos reservados.
