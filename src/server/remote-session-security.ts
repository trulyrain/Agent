import { createHash, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { StoreConflictError } from "./store";
import { remoteRpBinding } from "./remote-network-policy";

export const REMOTE_ACCESS_COOKIE = "ari_remote_session";
export const REMOTE_CSRF_COOKIE = "ari_remote_csrf";
export const REMOTE_CSRF_HEADER = "x-ari-csrf";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function remoteLoopbackRpBinding(request: Request) {
  return remoteRpBinding(request);
}

export function remoteTokenHash(value: string) {
  if (!BASE64URL.test(value) || value.length < 16 || value.length > 512) {
    throw new StoreConflictError("원격 세션 증명이 올바르지 않습니다.");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new StoreConflictError("원격 세션 증명이 올바르지 않습니다.");
  }
  return createHash("sha256").update(decoded).digest("hex");
}

export function remoteAccessToken(request: Request) {
  const value = requestCookie(request, REMOTE_ACCESS_COOKIE);
  if (!value) {
    throw new StoreConflictError("원격 세션 로그인이 필요합니다.");
  }
  return value;
}

export function assertRemoteCsrf(request: Request) {
  const cookie = requestCookie(request, REMOTE_CSRF_COOKIE);
  const header = request.headers.get(REMOTE_CSRF_HEADER);
  if (!cookie || !header || !safeEqual(cookie, header)) {
    throw new StoreConflictError("CSRF 증명이 올바르지 않습니다.");
  }
  return cookie;
}

export function setRemoteSessionCookies(
  response: NextResponse,
  input: {
    accessToken: string;
    csrfToken: string;
    absoluteExpiresAt: string;
    secure: boolean;
  },
) {
  const expires = new Date(input.absoluteExpiresAt);
  response.cookies.set(REMOTE_ACCESS_COOKIE, input.accessToken, {
    httpOnly: true,
    secure: input.secure,
    sameSite: "strict",
    path: "/api/remote",
    expires,
  });
  response.cookies.set(REMOTE_CSRF_COOKIE, input.csrfToken, {
    httpOnly: false,
    secure: input.secure,
    sameSite: "strict",
    path: "/",
    expires,
  });
}

function requestCookie(request: Request, name: string) {
  const cookie = request.headers.get("cookie");
  if (!cookie) return undefined;
  for (const entry of cookie.split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    if (entry.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(entry.slice(separator + 1).trim());
  }
  return undefined;
}

function safeEqual(left: string, right: string) {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}
