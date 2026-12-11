/**
 * HTTP client for the artifacts server API.
 * Fetches artifact content and metadata from the local artifacts server.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';

const DEFAULT_PORT = 4789;
const SERVER_CONFIG_PATH = join(os.homedir(), '.artifacts', 'server.json');

/**
 * Read artifacts server configuration from ~/.artifacts/server.json
 * Returns { port, token } or null if not found/readable
 */
async function readServerConfig() {
  try {
    const data = await readFile(SERVER_CONFIG_PATH, 'utf8');
    const config = JSON.parse(data);
    if (config.port && config.token) {
      return {
        port: Number(config.port) || DEFAULT_PORT,
        token: String(config.token),
      };
    }
  } catch {
    // File doesn't exist or can't be read - that's ok
  }
  return null;
}

/**
 * Get server config with fallback to environment variables.
 */
async function getServerConfig(settings) {
  const port = settings?.port || process.env.ARTIFACTS_PORT;
  const token = process.env.X_ARTIFACTS_TOKEN || process.env.ARTIFACTS_TOKEN;

  if (port && token) {
    return {
      port: Number(port) || DEFAULT_PORT,
      token: String(token),
    };
  }

  // Try reading from server.json
  const config = await readServerConfig();
  if (config) {
    return {
      port: settings?.port || config.port,
      token: config.token,
    };
  }

  return null;
}

/**
 * Create the base URL for the artifacts server.
 */
function makeBaseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

/**
 * Fetch raw artifact content from the server.
 * Returns { ok, content, error, status } or { ok: false, error, status } on failure.
 */
export async function fetchArtifactRaw(slug, settings) {
  const config = await getServerConfig(settings);
  if (!config) {
    return { ok: false, error: 'Artifacts server configuration not found' };
  }

  const url = `${makeBaseUrl(config.port)}/api/artifacts/${encodeURIComponent(slug)}/raw`;

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Artifacts-Token': config.token,
        'Host': '127.0.0.1',
      },
      // Don't follow redirects to avoid DNS rebinding
      redirect: 'manual',
    });

    if (!response.ok) {
      if (response.status === 404) {
        return { ok: false, error: 'Artifact not found or deleted', status: 404 };
      }
      return { ok: false, error: `HTTP ${response.status}`, status: response.status };
    }

    const contentType = response.headers.get('content-type') || '';
    const buffer = await response.arrayBuffer();
    const content = Buffer.from(buffer);

    return {
      ok: true,
      content,
      contentType,
      status: response.status,
    };
  } catch (err) {
    // Network errors, ECONNREFUSED, etc.
    return {
      ok: false,
      error: `Connection failed: ${err.message}`,
      status: null,
    };
  }
}

/**
 * Fetch artifact metadata.
 * Returns { ok, artifact, error, status } where artifact has { slug, name, type, createdAt, updatedAt, versions }
 */
export async function fetchArtifactMetadata(slug, settings) {
  const config = await getServerConfig(settings);
  if (!config) {
    return { ok: false, error: 'Artifacts server configuration not found' };
  }

  const url = `${makeBaseUrl(config.port)}/api/artifacts/${encodeURIComponent(slug)}`;

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Artifacts-Token': config.token,
        'Host': '127.0.0.1',
      },
      redirect: 'manual',
    });

    if (!response.ok) {
      if (response.status === 404) {
        return { ok: false, error: 'Artifact not found or deleted', status: 404 };
      }
      return { ok: false, error: `HTTP ${response.status}`, status: response.status };
    }

    const artifact = await response.json();
    return { ok: true, artifact, status: response.status };
  } catch (err) {
    return {
      ok: false,
      error: `Connection failed: ${err.message}`,
      status: null,
    };
  }
}

/**
 * Check if the artifacts server is running and accessible.
 * Returns { ok, health, error }
 */
export async function checkServerHealth(settings) {
  const config = await getServerConfig(settings);
  if (!config) {
    return { ok: false, error: 'Artifacts server configuration not found' };
  }

  const url = `${makeBaseUrl(config.port)}/api/health`;

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Artifacts-Token': config.token,
        'Host': '127.0.0.1',
      },
      redirect: 'manual',
    });

    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}`, status: response.status };
    }

    const health = await response.json();
    return { ok: true, health, status: response.status };
  } catch (err) {
    return {
      ok: false,
      error: `Connection failed: ${err.message}`,
      status: null,
    };
  }
}

/**
 * Get the URL for an artifact's raw content.
 * Useful for creating direct links (e.g., for img tags).
 */
export async function getArtifactUrl(slug, settings) {
  const config = await getServerConfig(settings);
  if (!config) {
    return null;
  }
  return `${makeBaseUrl(config.port)}/api/artifacts/${encodeURIComponent(slug)}/raw`;
}

/**
 * Synchronous version of readServerConfig for use in contexts where async is not available.
 * This reads from the cached config or environment variables only.
 */
export function getServerConfigSync(settings) {
  const port = settings?.port || process.env.ARTIFACTS_PORT;
  const token = process.env.X_ARTIFACTS_TOKEN || process.env.ARTIFACTS_TOKEN;

  if (port && token) {
    return {
      port: Number(port) || DEFAULT_PORT,
      token: String(token),
    };
  }

  return null;
}
