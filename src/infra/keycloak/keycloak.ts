import axios from "axios";
import { HttpException } from "../../utils/http-exception.ts";
import {
  keycloakAuthClientId,
  keycloakAuthClientSecret,
  keycloakClientId,
  keycloakClientSecret,
  keycloakDataClientId,
  keycloakDataClientSecret,
  keycloakRealm,
  keycloakUrl,
} from "./config.ts";
import { KEYCLOAK_ACTIONS_EMAIL } from "./enum.ts";
import winston from "../../winston.ts";
import { serializeError } from "../../utils/log-error.ts";

const logger = winston.child({ source: "KeycloakAPI" });

type M2MTokenType = "auth" | "data" | "admin";

/** Refresh this long before Keycloak's expiry so a token never lapses mid-call. */
const M2M_REFRESH_MARGIN_MS = 30_000;

const m2mTokens = new Map<M2MTokenType, { token: string; expiresAt: number }>();

export const getM2MToken = async (type: M2MTokenType): Promise<string> => {
  const cached = m2mTokens.get(type);
  if (cached && Date.now() < cached.expiresAt - M2M_REFRESH_MARGIN_MS) {
    return cached.token;
  }

  const result = await requestM2MToken(type);
  m2mTokens.set(type, result);
  return result.token;
};

/** Drops cached service tokens (tests). */
export const clearM2MTokenCache = () => m2mTokens.clear();

const requestM2MToken = async (
  type: M2MTokenType,
): Promise<{ token: string; expiresAt: number }> => {
  try {
    let clientId, clientSecret;
    if (type === "auth") {
      clientId = keycloakAuthClientId;
      clientSecret = keycloakAuthClientSecret;
    } else if (type === "data") {
      clientId = keycloakDataClientId;
      clientSecret = keycloakDataClientSecret;
    } else {
      clientId = keycloakClientId;
      clientSecret = keycloakClientSecret;
    }

    if (!clientId || !clientSecret) {
      throw new HttpException(500, "no auth credentials found");
    }

    const response = await axios.post(
      `${keycloakUrl}/realms/${keycloakRealm}/protocol/openid-connect/token`,
      new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
      }),
    );

    const expiresInSeconds = Number(response.data.expires_in);
    return {
      token: response.data.access_token,
      expiresAt: Date.now() +
        (Number.isFinite(expiresInSeconds) ? expiresInSeconds * 1000 : 0),
    };
    // deno-lint-ignore no-explicit-any
  } catch (error: any) {
    logger.error({
      message: "keycloak token request failed",
      error: serializeError(error),
    });
    throw new HttpException(500, error);
  }
};

export const createUser = async (body: {
  email: string;
  firstName: string;
  lastName: string;
  password: string;
}) => {
  const { email, firstName, lastName, password } = body;
  const m2mToken = await getM2MToken("admin");

  try {
    const response = await axios.post(
      `${keycloakUrl}/admin/realms/${keycloakRealm}/users`,
      {
        username: email,
        enabled: "true",
        firstName,
        lastName,
        email,
        credentials: [
          {
            type: "password",
            value: password,
            temporary: false,
          },
        ],
      },
      { headers: { Authorization: `Bearer ${m2mToken}` } },
    );
    const location = response.headers.location;
    const userId = location.split("users/")[1];
    return userId;
    // deno-lint-ignore no-explicit-any
  } catch (error: any) {
    logger.debug({
      message: "keycloak create user failed",
      error: serializeError(error),
    });
    const errorResponse = error?.response?.data;
    const errorMessage = errorResponse.errorMessage;
    const errorStatus = error?.status;
    if (!errorMessage) {
      if (errorStatus === 400 || errorStatus === 409) {
        throw new HttpException(
          error.status,
          errorResponse.error_description || errorResponse.error_description,
        );
      }
      throw new HttpException(500, error);
    }
    if (errorStatus === 400 || errorStatus === 409) {
      throw new HttpException(errorStatus, errorMessage);
    }
    throw new HttpException(500, errorMessage);
  }
};

export const executeActionsEmail = async (
  action: KEYCLOAK_ACTIONS_EMAIL,
  userId: string,
  errorOut: boolean,
) => {
  const m2mToken = await getM2MToken("admin");
  try {
    await axios.put(
      `${keycloakUrl}/admin/realms/${keycloakRealm}/users/${userId}/execute-actions-email`,
      [action],
      { headers: { Authorization: `Bearer ${m2mToken}` } },
    );
    // deno-lint-ignore no-explicit-any
  } catch (error: any) {
    logger.debug({
      message: "keycloak execute actions email failed",
      error: serializeError(error),
    });
    const errorInformation = error?.response?.data || error;
    if (errorOut) {
      throw new HttpException(500, errorInformation);
    } else {
      const logger = winston.child({ source: "executeActionsEmail" });
      logger.error({
        message: "execute actions email failed",
        error: serializeError(error),
      });
    }
  }
};
