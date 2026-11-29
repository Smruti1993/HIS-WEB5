/**
 * resolveChatUser.ts
 *
 * Security middleware for the Chat endpoints.
 * FAIL-CLOSED:
 *  - Extracts only username from `Bearer demo-token:<username>:<role>` (role in token is IGNORED).
 *  - Queries `app_users` in Supabase for the authoritative role and `is_active` status.
 *  - On missing config or DB error -> 503 Service Unavailable (never a fallback user).
 *  - On unknown or inactive user -> 401 Unauthorized.
 */
import { Request, Response, NextFunction } from 'express';
import { supabaseAdmin } from '../../lib/supabase';
import { normalizeRole } from './roleUtils';

export interface ChatUser {
  id: string;
  username: string;
  role: string;
  fullName: string;
}

export interface ChatRequest extends Request {
  chatUser?: ChatUser;
}

export const resolveChatUser = async (
  req: ChatRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    res.status(401).json({ error: 'Authorization header missing' });
    return;
  }

  // Support comma-separated headers (some proxies combine them)
  const parts = authHeader.split(',').map((p) => p.trim());
  const bearerPart = parts.find((p) => p.startsWith('Bearer '));
  if (!bearerPart) {
    res.status(401).json({ error: 'Authorization header malformed' });
    return;
  }

  const token = bearerPart.substring(7); // Remove "Bearer "

  // Parse demo-token: "demo-token:<username>:<role>"
  // We only care about the username — the role in the token is IGNORED.
  if (!token.startsWith('demo-token:')) {
    res.status(401).json({ error: 'Unsupported token format. Use demo-token.' });
    return;
  }

  const tokenParts = token.split(':');
  const username = tokenParts[1]?.trim();

  if (!username) {
    res.status(401).json({ error: 'Token does not contain a username' });
    return;
  }

  if (!process.env.SUPABASE_URL || (!process.env.SUPABASE_SERVICE_ROLE_KEY && !process.env.SUPABASE_ANON_KEY)) {
    console.error('[resolveChatUser] Supabase environment variables missing — failing closed (503)');
    res.status(503).json({ error: 'Authentication service unavailable' });
    return;
  }

  try {
    const { data, error } = await supabaseAdmin
      .from('app_users')
      .select('id, username, role, full_name, is_active')
      .eq('username', username)
      .maybeSingle();

    if (error) {
      console.error('[resolveChatUser] DB error (failing closed):', error.message);
      res.status(503).json({ error: 'Authentication service unavailable' });
      return;
    }

    if (!data || data.is_active === false) {
      res.status(401).json({ error: 'User not found or inactive' });
      return;
    }

    const canonicalRole = normalizeRole(data.role);
    if (canonicalRole === 'unknown') {
      res.status(401).json({ error: 'User role is not authorized for chat' });
      return;
    }

    req.chatUser = {
      id: data.id,
      username: data.username,
      role: canonicalRole,
      fullName: data.full_name ?? data.username,
    };

    next();
  } catch (err: any) {
    console.error('[resolveChatUser] Unexpected error (failing closed):', err?.message || err);
    res.status(503).json({ error: 'Authentication service unavailable' });
  }
};
