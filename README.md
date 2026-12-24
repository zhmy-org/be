# `zhmy-workshop/be` — Protected Backend API

**žmi_radionica** private backend service (`Node.js 22+`, `TypeScript`, `Fastify`, `PostgreSQL` / `Prisma`).

- **Auth & RBAC:** Unified `CUSTOMER` / `OPERATOR` / `ADMIN` accounts with Argon2id hashing and `HttpOnly` sessions (`/api/v1/auth/*`).
- **Protected Map Preview (Tier 1):** `POST /api/v1/maps/preview` — decimated open-shell mesh in normalized unit coordinates (no bottom cap or side walls, no physical `mm`).
- **Admin Fabrication Exports:** `POST /api/v1/admin/maps/export` — `ADMIN` / `OPERATOR` only (`.STL`, 16-bit `.PNG`, `.SVG`, `.JSON`).
- **Architecture & Decisions:** See `zhmy-workshop/specs` (`ADR-003`, `EPIC-006`).
