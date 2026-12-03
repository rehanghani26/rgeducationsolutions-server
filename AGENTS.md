# RGES server development guidelines

Read this file before changing the backend. Trace the request from its client call through the route, middleware, controller, service, and persistence layer. Check the active server entry point in `package.json` and the route mount in `server.js`.

## Naming and file structure

- Use PascalCase for Mongoose model names and their files, such as `Student.js`. Use camelCase for functions, variables, and other server source files, such as `studentRoutes.js` and `studentEnrollmentService.js`.
- Choose descriptive names. Start action functions with a verb, as in `getStudent`, `validateEnrollment`, and `updateAttendance`. Start boolean values and boolean-returning functions with a question prefix, as in `isActive`, `hasEnrollment`, and `canApproveLeave`.
- Use ES modules and include `.js` on relative JavaScript imports. Group imports by purpose and follow the repository's Prettier and ESLint settings.
- Give each function one responsibility. Keep registration and middleware in routes, HTTP handling in controllers, reusable business rules in services, schemas and indexes in models, and shared helpers in utilities.
- Keep explanatory comments close to the relevant code. Remove temporary logs and commented-out code before delivery. Preserve useful operational and audit logs.

## API contracts

- Reuse the established route, validation, pagination, and response helpers. Use `utils/responseUtil.js` where the endpoint follows its response format.
- Preserve the field names, nesting, status codes, and error format that existing callers rely on unless the task changes the contract. Validate body, query, and path parameters at the server boundary. Convert values only where the operation requires it.
- Share create and update validation or business logic where the rules match. Keep operation-specific requirements explicit.
- For a requested contract change, check the relevant callers in `ui` and `admin-ui` and update the affected integration in the same task.

## Authentication and record scope

- Authenticate protected routes using the existing middleware. Authorize school modules and actions through the shared role policy with `requireRoleAccess`. Keep permissions on roles. This applies to standard roles and custom roles.
- Derive the school from authenticated context and use `tenantContext` and scoped data access. Validate school ownership for referenced records as well as the primary record.
- Apply the role's record-level rules for personal data, linked students, assigned classes, and other assignments. For academic operations, use the resolved session context and enforce the current or read-only session rules.
- Use the platform-admin middleware for the platform routes. Apply the same role, tenant, and record checks when an AI tool calls a service directly.
- Use the existing audit helper for operations that require an audit record. Keep credentials, tokens, and sensitive record contents out of logs and error responses.

## Persistence

- Use the storage path already supported by the module. When a module supports MongoDB and the local fallback, preserve the scope and behavior of both. Return the module's unavailable response when the required database is offline.
- Use the existing transaction and locking helpers for related writes that must succeed together. Account for retries and concurrent requests when they can affect the result.
- Preserve support for older records. Review existing indexes and data shapes before changing constraints, and keep data migrations explicit.

## Before handing off a server change

- Verify through the normal API entry point. For changes that affect access, check an allowed account and a denied account. Include another school, an assigned or unassigned record, or a historical session when that boundary is relevant.
- Run the relevant existing tests or a focused local check against isolated data. Use `node --test` for the applicable files in `tests/` and run available lint or formatting checks for changed files.
- Report which entry point and storage path were exercised, along with anything that still needs verification.
