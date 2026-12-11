import { WEBHOOK_API_VERSION } from '@agentport/shared';
import { ExternalLink } from 'lucide-react';
import type { RefObject } from 'react';

import { CopyButton } from '../copy-button.js';
import { DetailInspector } from '../detail-inspector.js';
import { buttonVariants } from '../ui/button.js';
import { inUrl, rowsOf } from './shared.js';

const INBOUND_PAYLOAD_EX = `{
  "eventId": "evt_20261211_001",
  "message": "请汇总今日巡检异常",
  "conversationId": "conv_optional",
  "metadata": {
    "ticketId": "INC-42"
  }
}`;

const EVENT_ENVELOPE_EX = `{
  "id": "evt_01j...",
  "object": "event",
  "type": "run.completed",
  "apiVersion": "${WEBHOOK_API_VERSION}",
  "createdAt": "2026-12-11T08:00:00.000Z",
  "data": {
    "runId": "run_01j...",
    "agentId": "agt_01j...",
    "status": "succeeded",
    "metadata": { "ticketId": "INC-42" }
  }
}`;

export function SignatureDocSheet({
  open,
  onClose,
  triggerRef,
}: {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  return (
    <DetailInspector
      item={open ? true : null}
      onClose={onClose}
      triggerRef={triggerRef}
      title="签名与事件协议"
      description="入站触发、出站事件投递与外部 API 共用的签名、信封及幂等约定。"
      actions={
        <a
          href="/api/v1/docs"
          target="_blank"
          rel="noreferrer"
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          <ExternalLink data-icon="inline-start" aria-hidden="true" /> 开放 API 文档
        </a>
      }
      sections={() => [
        {
          title: '入站触发端点',
          content: (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-code-line bg-code px-3 py-2">
              <code className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-fg">
                POST {inUrl('<endpointId>')}
              </code>
              <CopyButton value={inUrl('<endpointId>')} label="复制入站端点模板" className="shrink-0" />
            </div>
          ),
        },
        {
          title: '单头多签名格式',
          rows: rowsOf([
            ['Agentport-Signature', 't=<unix_sec>,v1=<hex>[,v1=<hex_old>]', true],
            ['签名载荷', 'HMAC-SHA256(secret, `${t}.${rawBody}`)', true],
            ['时间窗口', 't 为 Unix 秒级时间戳，超出 5 分钟窗口将被拒绝。'],
            ['无停机轮换', '轮换宽限期内出站同时附带新旧 v1 签名，入站任一 v1 命中即验签通过。'],
          ]),
        },
        {
          title: '出站标准 Event 信封',
          badge: <CopyButton value={EVENT_ENVELOPE_EX} label="复制 Event 信封示例" showLabel />,
          content: (
            <div className="flex flex-col gap-2">
              <pre className="overflow-x-auto rounded-lg border border-code-line bg-code p-3 font-mono text-xs leading-relaxed text-fg">
                <code>{EVENT_ENVELOPE_EX}</code>
              </pre>
              <p className="text-xs leading-relaxed text-muted-foreground">
                固定包含 id、object（"event"）、type、apiVersion、createdAt 与 data 字段。
              </p>
            </div>
          ),
        },
        {
          title: '入站请求体与透传 (JSON)',
          badge: <CopyButton value={INBOUND_PAYLOAD_EX} label="复制入站请求体示例" showLabel />,
          content: (
            <pre className="overflow-x-auto rounded-lg border border-code-line bg-code p-3 font-mono text-xs leading-relaxed text-fg">
              <code>{INBOUND_PAYLOAD_EX}</code>
            </pre>
          ),
        },
        {
          title: 'metadata 透传与幂等头',
          rows: rowsOf([
            ['metadata', '可选键值对象，持久化到 Run 并原样透传到状态查询与 Webhook 事件。'],
            ['eventId', '入站请求体内的必填幂等键，重复事件不会重复创建运行。'],
            ['Idempotency-Key', '开放 API 可选幂等请求头；入站请求如携带则须与 body.eventId 一致。', true],
            ['Idempotency-Replayed', '命中幂等重放缓存时，响应头返回 true。', true],
          ]),
        },
        {
          title: '校验注意事项',
          content: (
            <ul className="flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
              <li>使用原始请求体字节串（rawBody）参与签名，避免重新序列化 JSON 导致验签失败。</li>
              <li>校验 v1 摘要时拆分逗号分隔项并逐一做常量时间比对，即可兼容密钥轮换宽限期。</li>
            </ul>
          ),
        },
      ]}
    />
  );
}
