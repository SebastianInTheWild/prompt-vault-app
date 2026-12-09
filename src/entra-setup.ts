import { randomUUID } from "node:crypto";

/**
 * Legt die Entra-App für den Prompt Vault per Microsoft Graph an (Device-Code-Anmeldung eines Administrators).
 * Dasselbe tut scripts/entra-app.ps1. Das Admin-Token wird nur für diese Aufrufe verwendet und nicht gespeichert.
 */

/** Öffentlicher Client "Microsoft Graph Command Line Tools" (derselbe, den Connect-MgGraph nutzt). */
export const GRAPH_CLI_CLIENT_ID = "14d82eec-204b-4c2f-b7e8-296a70dab67e";
const SCOPE = [
  "https://graph.microsoft.com/Application.ReadWrite.All",
  "https://graph.microsoft.com/AppRoleAssignment.ReadWrite.All",
  "https://graph.microsoft.com/User.Read",
].join(" ");

export interface Endpoints {
  loginBase: string;
  graphBase: string;
}
export const defaultEndpoints: Endpoints = {
  loginBase: "https://login.microsoftonline.com",
  graphBase: "https://graph.microsoft.com/v1.0",
};

type Fetch = typeof fetch;

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export async function startDeviceCode(ep: Endpoints, f: Fetch = fetch): Promise<DeviceStart> {
  const r = await f(`${ep.loginBase}/organizations/oauth2/v2.0/devicecode`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: GRAPH_CLI_CLIENT_ID, scope: SCOPE }),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok || typeof j.device_code !== "string") {
    throw new Error(`Geräte-Anmeldung nicht möglich: ${String(j.error_description ?? j.error ?? r.status)}`.split("\r")[0]);
  }
  return {
    deviceCode: j.device_code,
    userCode: String(j.user_code),
    verificationUri: String(j.verification_uri ?? "https://microsoft.com/devicelogin"),
    expiresIn: Number(j.expires_in ?? 900),
    interval: Number(j.interval ?? 5),
  };
}

export type PollResult =
  | { status: "pending" }
  | { status: "done"; accessToken: string }
  | { status: "error"; message: string };

export async function pollDeviceCode(ep: Endpoints, deviceCode: string, f: Fetch = fetch): Promise<PollResult> {
  const r = await f(`${ep.loginBase}/organizations/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: GRAPH_CLI_CLIENT_ID,
      device_code: deviceCode,
    }),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (r.ok && typeof j.access_token === "string") return { status: "done", accessToken: j.access_token };
  const err = String(j.error ?? "");
  if (err === "authorization_pending" || err === "slow_down") return { status: "pending" };
  const msg =
    err === "authorization_declined" ? "Die Anmeldung wurde abgelehnt." :
    err === "expired_token" ? "Der Code ist abgelaufen. Bitte neu starten." :
    String(j.error_description ?? err ?? r.status).split("\r")[0];
  return { status: "error", message: msg };
}

export interface ProvisionInput {
  accessToken: string;
  publicUrl: string;
  appName?: string;
  userRoleValue?: string;
  adminRoleValue?: string;
  secretMonths?: number;
  /** Wartezeit zwischen Wiederholungen (Entra repliziert verzögert); in Tests 0. */
  retryDelayMs?: number;
}

export interface ProvisionResult {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  secretExpires: string;
  userRole: string;
  adminRole: string;
  adminUpn: string;
  adminOid: string;
  createdApp: boolean;
}

interface AppRole {
  id: string;
  allowedMemberTypes: string[];
  displayName: string;
  description: string;
  value: string;
  isEnabled: boolean;
}

export async function provisionApp(ep: Endpoints, inp: ProvisionInput, f: Fetch = fetch): Promise<ProvisionResult> {
  const name = inp.appName ?? "Prompt Vault";
  const userRoleValue = inp.userRoleValue ?? "PromptVault.User";
  const adminRoleValue = inp.adminRoleValue ?? "PromptVault.Admin";
  const redirect = `${inp.publicUrl.replace(/\/$/, "")}/auth/callback`;
  const delay = inp.retryDelayMs ?? 2000;

  async function graph<T = Record<string, any>>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<T> {
    const r = await f(`${ep.graphBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${inp.accessToken}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    const j = text ? JSON.parse(text) : {};
    if (!r.ok && !okStatuses.includes(r.status)) {
      const m = String(j?.error?.message ?? r.status).split("\n")[0];
      throw Object.assign(new Error(`Microsoft Graph ${method} ${path.split("?")[0]}: ${m}`), { status: r.status });
    }
    return j as T;
  }
  const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
    let last: unknown;
    for (let i = 0; i < 8; i++) {
      try { return await fn(); } catch (e) {
        last = e;
        const st = (e as { status?: number }).status;
        if (st !== 404 && st !== 400) throw e;
        if (delay) await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw last;
  };

  const me = await graph<{ id: string; userPrincipalName: string }>("GET", "/me?$select=id,userPrincipalName");
  const org = await graph<{ value: { id: string }[] }>("GET", "/organization?$select=id");
  const tenantId = org.value?.[0]?.id;
  if (!tenantId) throw new Error("Mandanten-ID konnte nicht ermittelt werden.");

  const mkRole = (value: string, display: string, desc: string, id?: string): AppRole =>
    ({ id: id ?? randomUUID(), allowedMemberTypes: ["User"], displayName: display, description: desc, value, isEnabled: true });
  const wanted = [
    mkRole(userRoleValue, "Prompt Vault Benutzer", "Darf den Prompt Vault nutzen und API-Tokens erzeugen."),
    mkRole(adminRoleValue, "Prompt Vault Administrator", "Darf zusätzlich die Einstellungen des Prompt Vault ändern."),
  ];

  // --- App-Registrierung (vorhandene wird ergänzt) ---
  const found = await graph<{ value: { id: string; appId: string; appRoles?: AppRole[]; web?: { redirectUris?: string[] } }[] }>(
    "GET", `/applications?$filter=${encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`)}&$select=id,appId,appRoles,web`);
  let appObjectId: string;
  let clientId: string;
  let roles: AppRole[];
  let createdApp = false;
  if (found.value?.length) {
    const a = found.value[0];
    appObjectId = a.id;
    clientId = a.appId;
    roles = [...(a.appRoles ?? [])];
    let changed = false;
    for (const w of wanted) if (!roles.some((r) => r.value === w.value)) { roles.push(w); changed = true; }
    const uris = a.web?.redirectUris ?? [];
    const needsUri = !uris.includes(redirect);
    if (changed || needsUri) {
      await graph("PATCH", `/applications/${appObjectId}`, {
        appRoles: roles,
        ...(needsUri ? { web: { redirectUris: [...uris, redirect] } } : {}),
      });
    }
  } else {
    const created = await graph<{ id: string; appId: string }>("POST", "/applications", {
      displayName: name,
      signInAudience: "AzureADMyOrg",
      web: { redirectUris: [redirect] },
      requiredResourceAccess: [{ resourceAppId: "00000003-0000-0000-c000-000000000000", resourceAccess: [{ id: "e1fc684b-dfd6-4b01-bbd6-58ee35e41d6e", type: "Scope" }] }],
      appRoles: wanted,
    });
    appObjectId = created.id;
    clientId = created.appId;
    roles = wanted;
    createdApp = true;
  }
  const userRole = roles.find((r) => r.value === userRoleValue)!;
  const adminRole = roles.find((r) => r.value === adminRoleValue)!;

  // --- Unternehmensanwendung, Zuweisung erforderlich ---
  const spList = await graph<{ value: { id: string }[] }>("GET", `/servicePrincipals?$filter=${encodeURIComponent(`appId eq '${clientId}'`)}&$select=id`);
  const spId = spList.value?.[0]?.id ?? (await retry(() => graph<{ id: string }>("POST", "/servicePrincipals", { appId: clientId }))).id;
  await retry(() => graph("PATCH", `/servicePrincipals/${spId}`, { appRoleAssignmentRequired: true }));

  // --- angemeldetes Konto beiden Rollen zuweisen ---
  const have = await graph<{ value: { principalId: string; appRoleId: string }[] }>("GET", `/servicePrincipals/${spId}/appRoleAssignedTo`);
  for (const role of [userRole, adminRole]) {
    if (have.value?.some((a) => a.principalId === me.id && a.appRoleId === role.id)) continue;
    await retry(() => graph("POST", `/servicePrincipals/${spId}/appRoleAssignedTo`, { principalId: me.id, resourceId: spId, appRoleId: role.id }));
  }

  // --- Client-Secret ---
  const end = new Date();
  end.setMonth(end.getMonth() + (inp.secretMonths ?? 24));
  const pw = await graph<{ secretText: string; endDateTime: string }>("POST", `/applications/${appObjectId}/addPassword`, {
    passwordCredential: { displayName: "Prompt Vault", endDateTime: end.toISOString() },
  });

  return {
    tenantId,
    clientId,
    clientSecret: pw.secretText,
    secretExpires: (pw.endDateTime ?? end.toISOString()).slice(0, 10),
    userRole: userRoleValue,
    adminRole: adminRoleValue,
    adminUpn: me.userPrincipalName,
    adminOid: me.id,
    createdApp,
  };
}
