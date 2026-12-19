// Ports and the fictional operator token the e2e servers use (playwright.config.ts starts them).
// E2E_PORT: the standalone server. Under Pantheon (pantheon-auth.spec.ts): Consus on the next port,
// and a stand-in for Pantheon's core-api, which records what Consus relays, on the one after.
export const PORT = Number(process.env.E2E_PORT ?? 18965);
export const PANTHEON_PORT = Number(process.env.E2E_PANTHEON_PORT ?? PORT + 1);
export const CORE_PORT = Number(process.env.E2E_CORE_PORT ?? PORT + 2);
export const OPERATOR_TOKEN = process.env.E2E_OPERATOR_TOKEN ?? "e2e-fictional-operator-token";
