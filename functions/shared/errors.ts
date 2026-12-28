/**
 * UrbantIA — Custom Error Classes
 */

export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 400,
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** What people read when something is missing; the id stays in the server log. */
const NOT_FOUND: Record<string, string> = {
  Action: "Esa acción ya no está disponible.",
  Amenity: "No encontramos esa amenidad.",
  Assembly: "No encontramos esa asamblea.",
  Building: "No encontramos el edificio.",
  BuildingAdmin: "No encontramos a ese administrador.",
  Charge: "No encontramos ese cargo.",
  Conversation: "No encontramos esa conversación.",
  Document: "No encontramos ese documento.",
  FinanceConfig: "Falta configurar la cuota y los datos de cobro del edificio.",
  Guard: "No encontramos a ese guardia.",
  HouseholdMember: "No encontramos a esa persona.",
  Maintenance: "No encontramos ese mantenimiento.",
  Package: "No encontramos ese paquete.",
  Reservation: "No encontramos esa reserva.",
  Resident: "No encontramos a ese residente.",
  Ticket: "No encontramos ese reporte.",
  Unit: "No encontramos ese departamento.",
  Visit: "No encontramos esa visita.",
  VisitPass: "No encontramos ese pase.",
};

export class NotFoundError extends AppError {
  constructor(entity: string, id: string) {
    super(NOT_FOUND[entity] ?? "No encontramos lo que buscas.", "NOT_FOUND", 404);
    console.warn(`${entity} not found: ${id}`);
    this.name = "NotFoundError";
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, "VALIDATION_ERROR", 400);
    this.name = "ValidationError";
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(message, "UNAUTHORIZED", 403);
    this.name = "UnauthorizedError";
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, "CONFLICT", 409);
    this.name = "ConflictError";
  }
}
