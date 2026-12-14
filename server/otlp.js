// OTLP/HTTP Trace 接收：支持 application/x-protobuf 与 application/json
// 将 OTel Span（Langfuse OTel 语义 + GenAI 语义约定）转换为 Langfuse ingestion 事件
'use strict';

/* ---------------- 极简 protobuf 解码器（仅覆盖 ExportTraceServiceRequest 所需字段） ---------------- */
class Reader {
  constructor(buf) { this.b = buf; this.p = 0; }
  eof() { return this.p >= this.b.length; }
  varint() {
    let r = 0n, s = 0n;
    for (;;) { const x = this.b[this.p++]; if (x === undefined) throw new Error('protobuf: truncated varint'); r |= BigInt(x & 0x7f) << s; if (!(x & 0x80)) break; s += 7n; }
    return r;
  }
  bytes() { const n = Number(this.varint()); const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  fixed64() { const v = this.b.readBigUInt64LE(this.p); this.p += 8; return v; }
  double() { const v = this.b.readDoubleLE(this.p); this.p += 8; return v; }
  skip(wt) { if (wt === 0) this.varint(); else if (wt === 1) this.p += 8; else if (wt === 2) this.bytes(); else if (wt === 5) this.p += 4; else throw new Error('protobuf: bad wire type ' + wt); }
  *fields() { while (!this.eof()) { const tag = Number(this.varint()); yield [tag >>> 3, tag & 7]; } }
}
const str = b => Buffer.from(b).toString('utf8');
const hexOf = b => Buffer.from(b).toString('hex');

function pAnyValue(buf) {
  const r = new Reader(buf);
  for (const [f, wt] of r.fields()) {
    if (f === 1 && wt === 2) return str(r.bytes());
    if (f === 2 && wt === 0) return r.varint() !== 0n;
    if (f === 3 && wt === 0) return Number(BigInt.asIntN(64, r.varint()));
    if (f === 4 && wt === 1) return r.double();
    if (f === 5 && wt === 2) { const a = new Reader(r.bytes()); const out = []; for (const [g, w] of a.fields()) { if (g === 1 && w === 2) out.push(pAnyValue(a.bytes())); else a.skip(w); } return out; }
    if (f === 6 && wt === 2) return pKvList(r.bytes());
    if (f === 7 && wt === 2) return hexOf(r.bytes());
    r.skip(wt);
  }
  return null;
}
function pKeyValue(buf) { const r = new Reader(buf); let k = '', v = null; for (const [f, wt] of r.fields()) { if (f === 1 && wt === 2) k = str(r.bytes()); else if (f === 2 && wt === 2) v = pAnyValue(r.bytes()); else r.skip(wt); } return [k, v]; }
function pKvList(buf) { const r = new Reader(buf); const o = {}; for (const [f, wt] of r.fields()) { if (f === 1 && wt === 2) { const [k, v] = pKeyValue(r.bytes()); o[k] = v; } else r.skip(wt); } return o; }
function pSpan(buf) {
  const r = new Reader(buf); const s = { attributes: {}, status: {} };
  for (const [f, wt] of r.fields()) {
    if (f === 1 && wt === 2) s.traceId = hexOf(r.bytes());
    else if (f === 2 && wt === 2) s.spanId = hexOf(r.bytes());
    else if (f === 4 && wt === 2) { const b = r.bytes(); s.parentSpanId = b.length ? hexOf(b) : ''; }
    else if (f === 5 && wt === 2) s.name = str(r.bytes());
    else if (f === 6 && wt === 0) s.kind = Number(r.varint());
    else if (f === 7 && wt === 1) s.startTimeUnixNano = r.fixed64().toString();
    else if (f === 8 && wt === 1) s.endTimeUnixNano = r.fixed64().toString();
    else if (f === 9 && wt === 2) { const [k, v] = pKeyValue(r.bytes()); s.attributes[k] = v; }
    else if (f === 15 && wt === 2) { const sr = new Reader(r.bytes()); for (const [g, w] of sr.fields()) { if (g === 2 && w === 2) s.status.message = str(sr.bytes()); else if (g === 3 && w === 0) s.status.code = Number(sr.varint()); else sr.skip(w); } }
    else r.skip(wt);
  }
  return s;
}
function pScopeSpans(buf) { const r = new Reader(buf); const spans = []; let scope = {}; for (const [f, wt] of r.fields()) { if (f === 1 && wt === 2) { const sr = new Reader(r.bytes()); for (const [g, w] of sr.fields()) { if (g === 1 && w === 2) scope.name = str(sr.bytes()); else if (g === 2 && w === 2) scope.version = str(sr.bytes()); else sr.skip(w); } } else if (f === 2 && wt === 2) spans.push(pSpan(r.bytes())); else r.skip(wt); } return { scope, spans }; }
function pResourceSpans(buf) {
  const r = new Reader(buf); const out = { resource: {}, scopeSpans: [] };
  for (const [f, wt] of r.fields()) {
    if (f === 1 && wt === 2) { const rr = new Reader(r.bytes()); for (const [g, w] of rr.fields()) { if (g === 1 && w === 2) { const [k, v] = pKeyValue(rr.bytes()); out.resource[k] = v; } else rr.skip(w); } }
    else if (f === 2 && wt === 2) out.scopeSpans.push(pScopeSpans(r.bytes()));
    else r.skip(wt);
  }
  return out;
}
function decodeProtobuf(buf) { const r = new Reader(buf); const rs = []; for (const [f, wt] of r.fields()) { if (f === 1 && wt === 2) rs.push(pResourceSpans(r.bytes())); else r.skip(wt); } return rs; }

/* ---------------- OTLP JSON ---------------- */
function jAny(v) {
  if (!v || typeof v !== 'object') return v;
  if ('stringValue' in v) return v.stringValue;
  if ('boolValue' in v) return v.boolValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(jAny);
  if ('kvlistValue' in v) return jAttrs(v.kvlistValue.values);
  if ('bytesValue' in v) return v.bytesValue;
  return null;
}
function jAttrs(list) { const o = {}; for (const kv of list || []) o[kv.key] = jAny(kv.value); return o; }
const jId = v => !v ? '' : /^[0-9a-f]+$/i.test(v) ? v.toLowerCase() : Buffer.from(v, 'base64').toString('hex'); // JSON 规范用 hex，部分实现用 base64
function decodeJson(obj) {
  return (obj.resourceSpans || obj.resource_spans || []).map(rs => ({
    resource: jAttrs((rs.resource || {}).attributes),
    scopeSpans: (rs.scopeSpans || rs.scope_spans || []).map(ss => ({
      scope: ss.scope || {},
      spans: (ss.spans || []).map(s => ({
        traceId: jId(s.traceId), spanId: jId(s.spanId), parentSpanId: jId(s.parentSpanId), name: s.name, kind: s.kind,
        startTimeUnixNano: String(s.startTimeUnixNano || 0), endTimeUnixNano: String(s.endTimeUnixNano || 0),
        attributes: jAttrs(s.attributes), status: s.status || {},
      })),
    })),
  }));
}

/* ---------------- OTel Span → Langfuse 事件 ---------------- */
const nanoIso = n => { const v = BigInt(n || 0); return v > 0n ? new Date(Number(v / 1000000n)).toISOString() : null; };
const parseMaybe = v => { if (typeof v !== 'string') return v; const t = v.trim(); if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')) || (t.length > 1 && t.startsWith('"') && t.endsWith('"'))) { try { return JSON.parse(t); } catch { } } return v; };
function prefixed(a, p) { const o = {}; for (const k in a) if (k.startsWith(p)) o[k.slice(p.length)] = parseMaybe(a[k]); return o; }
const first = (...xs) => xs.find(x => x !== undefined && x !== null && x !== '');

function toLangfuseEvents(resourceSpans) {
  const events = []; let sdk = null; let n = 0;
  for (const rs of resourceSpans) {
    const res = rs.resource || {};
    for (const ss of rs.scopeSpans) {
      const scope = ss.scope || {};
      if (!sdk) sdk = scope.name ? `${scope.name}${scope.version ? '/' + scope.version : ''}` : (res['telemetry.sdk.name'] ? `otel-${res['telemetry.sdk.language'] || ''}` : 'otel');
      for (const s of ss.spans) {
        const a = s.attributes || {};
        const traceId = s.traceId, id = s.spanId, ts = nanoIso(s.startTimeUnixNano);
        // trace 级属性（任何 span 上都可能出现）
        const tMeta = { ...(typeof a['langfuse.trace.metadata'] === 'object' ? a['langfuse.trace.metadata'] : parseMaybe(a['langfuse.trace.metadata']) || {}), ...prefixed(a, 'langfuse.trace.metadata.') };
        const tb = {
          id: traceId, timestamp: ts,
          name: first(a['langfuse.trace.name'], !s.parentSpanId ? s.name : undefined),
          userId: first(a['langfuse.user.id'], a['user.id']), sessionId: first(a['langfuse.session.id'], a['session.id']),
          input: parseMaybe(a['langfuse.trace.input']), output: parseMaybe(a['langfuse.trace.output']),
          tags: Array.isArray(a['langfuse.trace.tags']) ? a['langfuse.trace.tags'] : parseMaybe(a['langfuse.trace.tags']),
          release: first(a['langfuse.release'], res['service.version']), version: a['langfuse.version'],
          metadata: Object.keys(tMeta).length ? tMeta : undefined,
        };
        if (!tb.metadata && res['service.name'] && !s.parentSpanId) tb.metadata = { service: res['service.name'] };
        events.push({ id: `otel-t-${id}-${n++}`, type: 'trace-create', timestamp: ts, body: tb });

        // observation
        const model = first(a['langfuse.observation.model.name'], a['gen_ai.request.model'], a['gen_ai.response.model'], a['llm.model_name']);
        let otype = String(first(a['langfuse.observation.type'], model ? 'generation' : 'span')).toLowerCase();
        const ud = parseMaybe(a['langfuse.observation.usage_details']);
        const usage = (ud && typeof ud === 'object') ? ud : {};
        const inTok = first(a['gen_ai.usage.input_tokens'], a['gen_ai.usage.prompt_tokens'], a['llm.token_count.prompt']);
        const outTok = first(a['gen_ai.usage.output_tokens'], a['gen_ai.usage.completion_tokens'], a['llm.token_count.completion']);
        if (!Object.keys(usage).length && (inTok != null || outTok != null)) { usage.input = Number(inTok || 0); usage.output = Number(outTok || 0); }
        const oMeta = { ...(typeof a['langfuse.observation.metadata'] === 'object' ? a['langfuse.observation.metadata'] : parseMaybe(a['langfuse.observation.metadata']) || {}), ...prefixed(a, 'langfuse.observation.metadata.') };
        let level = a['langfuse.observation.level'];
        if (!level && s.status && Number(s.status.code) === 2) level = 'ERROR';
        let cst = parseMaybe(a['langfuse.observation.completion_start_time']);
        if (typeof cst === 'string') cst = cst.replace(/^"|"$/g, '');
        const body = {
          id, traceId, parentObservationId: s.parentSpanId || null, name: s.name,
          startTime: ts, endTime: nanoIso(s.endTimeUnixNano),
          input: parseMaybe(first(a['langfuse.observation.input'], a['gen_ai.prompt'], a['input.value'])),
          output: parseMaybe(first(a['langfuse.observation.output'], a['gen_ai.completion'], a['output.value'])),
          metadata: Object.keys(oMeta).length ? oMeta : undefined,
          level, statusMessage: first(a['langfuse.observation.status_message'], s.status && s.status.message),
          model, usageDetails: Object.keys(usage).length ? usage : undefined, completionStartTime: cst || undefined,
        };
        events.push({ id: `otel-o-${id}-${n++}`, type: `${otype}-create`, timestamp: ts, body });
      }
    }
  }
  return { events, sdk };
}

function parseOtlp(buf, contentType) {
  const rs = /json/i.test(contentType || '') ? decodeJson(JSON.parse(buf.toString('utf8'))) : decodeProtobuf(buf);
  return toLangfuseEvents(rs);
}

module.exports = { parseOtlp, decodeProtobuf, decodeJson, toLangfuseEvents };
