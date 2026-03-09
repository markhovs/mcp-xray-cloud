const DEFAULT_BASE_URL = "https://xray.cloud.getxray.app";

interface AuthToken {
  token: string;
  expiresAt: number;
}

export class XrayCloudClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private cachedToken: AuthToken | null = null;

  constructor() {
    this.baseUrl = (
      process.env.XRAY_BASE_URL ?? DEFAULT_BASE_URL
    ).replace(/\/$/, "");
    this.clientId = process.env.XRAY_CLIENT_ID ?? "";
    this.clientSecret = process.env.XRAY_CLIENT_SECRET ?? "";

    if (!this.clientId || !this.clientSecret) {
      throw new Error(
        "XRAY_CLIENT_ID and XRAY_CLIENT_SECRET environment variables are required"
      );
    }
  }

  private async authenticate(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }

    const res = await fetch(`${this.baseUrl}/api/v2/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Xray authentication failed (${res.status}): ${text}`);
    }

    const token = (await res.text()).replace(/^"|"$/g, "");
    this.cachedToken = {
      token,
      expiresAt: Date.now() + 50 * 60 * 1000, // 50 minutes
    };
    return token;
  }

  async graphql<T = unknown>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<T> {
    const token = await this.authenticate();
    const res = await fetch(`${this.baseUrl}/api/v2/graphql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GraphQL request failed (${res.status}): ${text}`);
    }

    const json = (await res.json()) as {
      data?: T;
      errors?: Array<{ message: string }>;
    };

    if (json.errors?.length) {
      throw new Error(
        `GraphQL errors: ${json.errors.map((e) => e.message).join(", ")}`
      );
    }

    return json.data as T;
  }

  async restPost(
    path: string,
    body: string,
    contentType = "application/json"
  ): Promise<unknown> {
    const token = await this.authenticate();
    const res = await fetch(`${this.baseUrl}/api/v2${path}`, {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        Authorization: `Bearer ${token}`,
      },
      body,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`REST request failed (${res.status}): ${text}`);
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async restGet(path: string): Promise<unknown> {
    const token = await this.authenticate();
    const res = await fetch(`${this.baseUrl}/api/v2${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`REST request failed (${res.status}): ${text}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return res.json();
    }
    return res.text();
  }
}
