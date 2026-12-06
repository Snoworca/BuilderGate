/**
 * Security Headers Middleware using Helmet
 * Phase 1: Security Infrastructure
 *
 * Implements HTTP security headers including HSTS, CSP, X-Frame-Options, etc.
 */

import helmet from 'helmet';
import type { RequestHandler } from 'express';
import { SECURITY_HEADERS } from '../utils/constants.js';
import { DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE } from '../services/decision/decisionHtmlFrame.js';

export interface SecurityHeadersOptions {
  /** Enable HSTS (HTTP Strict Transport Security) */
  enableHSTS?: boolean;
  /** Custom CSP directives */
  cspDirectives?: Record<string, string[]>;
}

/**
 * Create security headers middleware with helmet
 *
 * Headers applied:
 * - Strict-Transport-Security: HTTPS enforcement
 * - X-Content-Type-Options: nosniff
 * - X-Frame-Options: DENY
 * - X-XSS-Protection: 0 (legacy, disabled as per modern recommendations)
 * - Content-Security-Policy: XSS prevention
 * - Referrer-Policy: strict-origin-when-cross-origin
 * - Permissions-Policy: feature restrictions
 */
export function createSecurityHeadersMiddleware(
  options: SecurityHeadersOptions = {}
): RequestHandler {
  const { enableHSTS = true, cspDirectives } = options;

  // Default CSP directives for terminal application
  const defaultCspDirectives = {
    defaultSrc: ["'self'"],
    // SEC-DEC-004 AC-9: a srcdoc frame keeps this policy, so the fixed height script of a decision HTML background
    // runs only when its hash is here too.
    scriptSrc: ["'self'", DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE],
    styleSrc: ["'self'", "'unsafe-inline'"],  // xterm.js requires inline styles
    connectSrc: ["'self'"],                    // SSE connections
    imgSrc: ["'self'", 'data:', 'blob:'],     // data: icons, blob: image viewer
    fontSrc: ["'self'"],
    objectSrc: ["'none'"],
    mediaSrc: ["'none'"],
    // SEC-MDE-002 AC-3: the HTML viewer frames /api/html-view/... (same origin, itself sandboxed
    // to an opaque origin by its own CSP). Nothing else on the origin may be framed: the view route
    // replaces frame-ancestors for its own responses only.
    frameSrc: ["'self'"],
    frameAncestors: ["'none'"],               // Clickjacking prevention
    formAction: ["'self'"],
    baseUri: ["'self'"],
    upgradeInsecureRequests: []               // Upgrade HTTP to HTTPS
  };

  // Merge custom directives
  const finalCspDirectives = cspDirectives
    ? { ...defaultCspDirectives, ...cspDirectives }
    : defaultCspDirectives;

  return helmet({
    // HSTS - force HTTPS connections
    hsts: enableHSTS
      ? {
          maxAge: SECURITY_HEADERS.HSTS_MAX_AGE,
          includeSubDomains: true,
          preload: false  // Don't preload for localhost/development
        }
      : false,

    // Content Security Policy
    contentSecurityPolicy: {
      directives: finalCspDirectives
    },

    // X-Frame-Options - prevent clickjacking
    frameguard: {
      action: 'deny'
    },

    // X-Content-Type-Options - prevent MIME sniffing
    noSniff: true,

    // X-XSS-Protection - disabled as per modern recommendations
    // Modern browsers should use CSP instead
    xssFilter: false,

    // Referrer-Policy - limit referrer information
    referrerPolicy: {
      policy: SECURITY_HEADERS.REFERRER_POLICY
    },

    // X-DNS-Prefetch-Control - control DNS prefetching
    dnsPrefetchControl: {
      allow: false
    },

    // X-Download-Options - prevent IE from executing downloads
    ieNoOpen: true,

    // X-Permitted-Cross-Domain-Policies - prevent Adobe cross-domain access
    permittedCrossDomainPolicies: {
      permittedPolicies: 'none'
    },

    // Hide X-Powered-By header
    hidePoweredBy: true,

    // Origin-Agent-Cluster - hint for process isolation
    originAgentCluster: true
  }) as RequestHandler;
}

/**
 * Create a middleware that adds Cache-Control headers for security
 * Prevents caching of sensitive responses
 */
export function createNoCacheMiddleware(): RequestHandler {
  return (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
  };
}

/**
 * Create a middleware that adds Permissions-Policy header
 * Restricts browser features that the application can use
 */
export function createPermissionsPolicyMiddleware(): RequestHandler {
  const policy = [
    'accelerometer=()',
    'ambient-light-sensor=()',
    'autoplay=()',
    'battery=()',
    'camera=()',
    'cross-origin-isolated=()',
    'display-capture=()',
    'document-domain=()',
    'encrypted-media=()',
    'execution-while-not-rendered=()',
    'execution-while-out-of-viewport=()',
    'fullscreen=(self)',
    'geolocation=()',
    'gyroscope=()',
    'keyboard-map=()',
    'magnetometer=()',
    'microphone=()',
    'midi=()',
    'navigation-override=()',
    'payment=()',
    'picture-in-picture=()',
    // @req FR-PASSKEY-001 AC-2: passkey sign-in and registration run in the app's own document.
    // The sandboxed HTML viewer has an opaque origin, so `self` does not reach it.
    'publickey-credentials-create=(self)',
    'publickey-credentials-get=(self)',
    'screen-wake-lock=()',
    'sync-xhr=()',
    'usb=()',
    'web-share=()',
    'xr-spatial-tracking=()'
  ].join(', ');

  return (_req, res, next) => {
    res.setHeader('Permissions-Policy', policy);
    next();
  };
}
