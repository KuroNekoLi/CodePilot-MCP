// This is a conservative guard for common credentials and contact or customer
// identifiers. It does not guarantee detection of arbitrary private data.
const secretKey = "(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|client[_-]?secret|secret|authorization|proxy-authorization|cookie|set-cookie|customer[_-]?id|account[_-]?number|email|phone|ssn|national[_-]?id)";
const jsonSecret = new RegExp('("' + secretKey + '"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"', "giu");
const assignedSecret = new RegExp("(\\b" + secretKey + "\\s*[:=]\\s*)(?:\"[^\"\\n]*\"|'[^'\\n]*'|[^\\s,;\"'<>]+)", "giu");

export function scrubMemoryText(value: string) {
  return value
    .replace(/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@"']+:[^\s/@"']+@/g, "[REDACTED_URL_CREDENTIALS]@")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:Bearer\s+)[A-Za-z0-9_.~+/=-]{8,}\b/giu, "[REDACTED_AUTH]")
    .replace(/((?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer|basic)\s+[^\s"']+/gi, "$1[REDACTED]")
    .replace(/("(?:customer[_-]?id|account[_-]?number|ssn|national[_-]?id|phone)"\s*:\s*)-?\d+/giu, '$1"[REDACTED]"')
    .replace(jsonSecret, '$1"[REDACTED]"')
    .replace(assignedSecret, "$1[REDACTED]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "[REDACTED_EMAIL]");
}
