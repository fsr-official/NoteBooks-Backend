# NoteBooks Backend

The v2.6 API service for NoteBooks-Client and NoteBooks-Electron. The
normative API contract and canonical test fixtures belong to
NoteBooks-Developers; this repository owns the server implementation and its
provider-side tests.

Only this service may hold server credentials or access privileged data
services. Development and tests must use isolated non-production resources.
Do not copy production environment values into this repository.

This repository is local-only during the current v2.6 work. No Git remote,
Vercel project, production domain, or deployment is configured.
