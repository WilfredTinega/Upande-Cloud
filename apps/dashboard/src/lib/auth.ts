import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { authApi, clearToken, setToken, UNAUTHORIZED_EVENT } from "./api";
import type { User } from "../types";

interface AuthContextValue {
  user: User | null;
  token: string | null;
  loading: boolean;
  // Set to the admin's email when the current session is an impersonation.
  impersonatedBy: string | null;
  login: (email: string, password: string) => Promise<void>;
  /** Sign up (joins `organization.slug` or creates `organization.name`); returns the approval notice. */
  register: (
    name: { firstName: string; lastName?: string },
    email: string,
    password: string,
    organization: { slug?: string; name?: string },
  ) => Promise<string>;
  logout: () => void;
  // Adopt an impersonation token (from /impersonate#token=...) and load the user.
  adoptToken: (token: string) => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setTokenState] = useState<string | null>(() => localStorage.getItem("upande-token"));
  const [impersonatedBy, setImpersonatedBy] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const navigate = useNavigate();

  useEffect(() => {
    const storedToken = localStorage.getItem("upande-token");
    if (!storedToken) {
      setLoading(false);
      return;
    }
    // Only a 401/403 means the session is gone. A network error / 5xx (API
    // restarting, a deploy in progress) is retried with backoff and the token
    // kept — it must not sign the user out.
    let cancelled = false;
    const load = async () => {
      for (let attempt = 0; attempt < 5 && !cancelled; attempt++) {
        try {
          const { user: fetchedUser, impersonatedBy: imp } = await authApi.me();
          if (cancelled) return;
          setUser(fetchedUser);
          setImpersonatedBy(imp ?? null);
          return;
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 401 || status === 403) {
            clearToken();
            setTokenState(null);
            setUser(null);
            setImpersonatedBy(null);
            return;
          }
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        }
      }
    };
    void load().finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, []);

  // Any authenticated request that gets 401 (session revoked / expired).
  useEffect(() => {
    const onUnauthorized = () => {
      setTokenState(null);
      setUser(null);
      setImpersonatedBy(null);
      navigate("/login", { replace: true });
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [navigate]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await authApi.login({ email, password });
    setToken(res.token);
    setTokenState(res.token);
    setUser(res.user);
    setImpersonatedBy(null);
  }, []);

  // Adopt a token minted elsewhere (an admin impersonation session). Stores it,
  // verifies it via /me, and captures who is impersonating.
  const adoptToken = useCallback(async (incoming: string) => {
    setToken(incoming);
    setTokenState(incoming);
    const { user: fetchedUser, impersonatedBy: imp } = await authApi.me();
    setUser(fetchedUser);
    setImpersonatedBy(imp ?? null);
  }, []);

  const register = useCallback(
    async (
      name: { firstName: string; lastName?: string },
      email: string,
      password: string,
      organization: { slug?: string; name?: string },
    ) => {
      // No session yet: the account waits for an administrator's approval.
      const res = await authApi.register({
        firstName: name.firstName,
        lastName: name.lastName || undefined,
        email,
        password,
        organizationSlug: organization.slug,
        organizationName: organization.name,
      });
      return res.message;
    },
    [],
  );

  const logout = useCallback(() => {
    clearToken();
    setTokenState(null);
    setUser(null);
    setImpersonatedBy(null);
    navigate("/login");
  }, [navigate]);

  const value: AuthContextValue = {
    user,
    token,
    loading,
    impersonatedBy,
    login,
    register,
    logout,
    adoptToken,
  };

  return React.createElement(AuthContext.Provider, { value }, children);
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return ctx;
}
