import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowDown,
  Check,
  CircleHelp,
  Copy,
  RefreshCw,
  Wrench,
} from 'lucide-react';
import type { Bot, UiMessage } from '../types';
import { BotAvatar } from './BotAvatar';
import { ImageLightboxScope, LightboxImage } from './ImageLightbox';

import { MarkdownMessage } from './MarkdownMessage';
import { AnimatePresence, motion } from 'motion/react';
import { BrandMark } from './BrandMark';

interface CopyButtonProps {
  text: string;
  label: string;
}

function CopyButton({ text, label }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="message-action"
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1_600);
        }).catch(() => undefined);
      }}
      aria-label={copied ? '已复制' : label}
      title={copied ? '已复制' : label}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

const UserMessage = memo(function UserMessage({ message }: { message: UiMessage }) {
  const stateLabel = message.state === 'sending'
    ? '正在提交'
    : message.state === 'uncertain'
      ? '结果待确认'
      : message.state === 'reply_failed'
        ? '回复失败'
        : message.state === 'failed'
          ? '未提交'
          : '';

  return (
    <motion.article className="message-row message-row-user"
      initial={message.state === 'sending' ? { opacity: 0, y: 8 } : false}
      animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.18 }}>
      <div className="user-message-stack">
        {message.attachments && message.attachments.length > 0 ? (
          <div className="message-attachment-list">
            {message.attachments.map((attachment, index) => (
              attachment.previewUrl ? (
                <LightboxImage
                  key={`${attachment.name}-${index}`}
                  className="message-attachment-image"
                  src={attachment.previewUrl}
                  alt={attachment.name}
                />
              ) : (
                <span
                  key={`${attachment.name}-${index}`}
                  className="message-attachment"
                  title={attachment.name}
                >
                  {attachment.name}
                </span>
              )
            ))}
          </div>
        ) : null}
        {message.content ? (
          <div className="user-bubble">{message.content}</div>
        ) : null}
        <div className="user-message-meta">
          {message.content ? <CopyButton text={message.content} label="复制消息" /> : null}
          {stateLabel ? (
            <span className="message-state" data-state={message.state}>
              {message.state === 'uncertain' ? (
                <CircleHelp size={12} aria-hidden="true" />
              ) : message.state === 'failed' || message.state === 'reply_failed' ? (
                <AlertCircle size={12} aria-hidden="true" />
              ) : null}
              {stateLabel}
            </span>
          ) : null}
        </div>
      </div>
    </motion.article>
  );
});

const AssistantMessage = memo(function AssistantMessage({ bot, message }: { bot: Bot; message: UiMessage }) {
  const statusLabels: Record<string, string> = { proposed: '等待执行', evaluating: '检查中', authorized: '已授权',
    intent_committed: '准备执行', executing: '执行中', awaiting_approval: '等待审批', succeeded: '已完成',
    denied: '已拒绝', failed: '失败', cancelled: '已取消', not_started: '未执行', abandoned: '已中止' };
  return (
    <motion.article className="message-row message-row-assistant"
      initial={false}
      animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.2 }}>
      <BotAvatar bot={bot} size="sm" working={!!message.streaming} />
      <div className="assistant-message-body">
        {message.content ? <MarkdownMessage content={message.content} streaming={message.streaming} /> : null}
        {message.toolCalls?.length ? <div className="message-tool-list" aria-label="工具调用">
          {message.toolCalls.map((tool) => <span key={tool.id}><Wrench size={13} /> {tool.name} · {statusLabels[tool.status] ?? tool.status}</span>)}
        </div> : message.toolNames?.length ? <div className="message-tool-list" aria-label="工具调用">
          {message.toolNames.map((name, index) => <span key={`${name}-${index}`}><Wrench size={13} /> {name}</span>)}
        </div> : null}
        <div className="assistant-actions">
          <CopyButton text={message.content} label="复制回复" />
        </div>
      </div>
    </motion.article>
  );
});

function TypingRow({ bot }: { bot: Bot }) {
  return (
    <div className="assistant-typing page-content-enter" role="status" aria-live="polite">
      <BotAvatar bot={bot} size="sm" working />
      <div className="typing-copy">
        <span>{bot.name} 正在思考…</span>
      </div>
    </div>
  );
}

interface ConversationViewProps {
  bot: Bot;
  messages: UiMessage[];
  loading: boolean;
  error: string | undefined;
  sending: boolean;
  onReload: () => void;
  composer: ReactNode;
}

export function ConversationView({
  bot,
  messages,
  loading,
  error,
  sending,
  onReload,
  composer,
}: ConversationViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const scrollFrame = useRef<number | null>(null);
  const lastFrameTime = useRef(0);
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const lastMessageLength = messages.at(-1)?.content.length ?? 0;

  const cancelFollow = () => {
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
    lastFrameTime.current = 0;
  };

  const animateFollow = () => {
    const container = scrollRef.current;
    if (!container) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      cancelFollow();
      container.scrollTop = container.scrollHeight;
      return;
    }
    if (scrollFrame.current !== null) return;
    const tick = (time: number) => {
      if (!followBottom.current) {
        cancelFollow();
        return;
      }
      const target = container.scrollHeight - container.clientHeight;
      const distance = target - container.scrollTop;
      if (Math.abs(distance) <= 3) {
        container.scrollTop = target;
        cancelFollow();
        return;
      }
      const elapsed = lastFrameTime.current ? Math.min(time - lastFrameTime.current, 50) : 16;
      lastFrameTime.current = time;
      container.scrollTop += distance * (1 - Math.exp(-elapsed / 65));
      scrollFrame.current = requestAnimationFrame(tick);
    };
    scrollFrame.current = requestAnimationFrame(tick);
  };

  const setFollowing = (following: boolean) => {
    followBottom.current = following;
    if (scrollRef.current) scrollRef.current.dataset.following = String(following);
  };

  useLayoutEffect(() => {
    cancelFollow();
    setFollowing(true);
    const container = scrollRef.current;
    if (container && !loading) container.scrollTop = container.scrollHeight;
    return cancelFollow;
  }, [bot.id, loading]);

  useLayoutEffect(() => {
    if (loading || !followBottom.current) return;
    animateFollow();
  }, [lastMessageLength, messages.length, sending, loading]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    const column = container?.firstElementChild;
    if (!container || !column || loading) return;
    const observer = new ResizeObserver(() => {
      if (!followBottom.current) return;
      if (sendingRef.current) { animateFollow(); return; }
      // History diagrams and images acquire their size asynchronously. Keep
      // the bottom anchored in the same frame, before the browser paints.
      // Animating this correction makes opening a conversation visibly jump.
      cancelFollow();
      container.scrollTop = container.scrollHeight;
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, [loading]);

  useEffect(() => {
    if (loading || messages.length === 0) setShowScrollToBottom(false);
  }, [loading, messages.length]);

  const handleScroll = () => {
    const container = scrollRef.current;
    if (!container) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    // Scroll events also arrive after a programmatic write, often after
    // another delta has already increased the height. Only user input
    // detaches following; reaching the bottom reattaches it.
    if (!followBottom.current && distanceFromBottom < 120) setFollowing(true);
    setShowScrollToBottom(distanceFromBottom > 120);
  };

  const scrollToBottom = () => {
    const container = scrollRef.current;
    if (!container) return;
    setShowScrollToBottom(false);
    setFollowing(true);
    animateFollow();
  };

  const hasStreamingReply = messages.some((message) => message.streaming);

  return (
    <ImageLightboxScope><section className="conversation" aria-label={`与 ${bot.name} 的对话`}>
      {!loading && messages.length === 0 ? <div className="conversation-watermark" aria-hidden="true">
          <BrandMark size={288} />
      </div> : null}
      <div className="conversation-scroll-shell">
        <div ref={scrollRef} className="conversation-scroll" onScroll={handleScroll}
          onWheel={event => {
            if (event.deltaY < 0) { cancelFollow(); setFollowing(false); }
          }}
          onTouchMove={() => { cancelFollow(); setFollowing(false); }}
          onKeyDown={event => {
            if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) { cancelFollow(); setFollowing(false); }
          }}
          onPointerDown={event => {
            if (event.target === event.currentTarget) { cancelFollow(); setFollowing(false); }
          }}>
          <div className={`conversation-column${loading ? '' : ' page-content-enter'}`} aria-busy={loading}>
            {!loading && (
              <AnimatePresence initial={false}>{messages.map((message) => (
                message.role === 'user'
                  ? <UserMessage key={message.renderKey ?? message.id} message={message} />
                  : message.role === 'assistant'
                    ? <AssistantMessage key={message.renderKey ?? message.id} bot={bot} message={message} />
                    : <motion.p key={message.id} className="system-message"
                      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                      transition={{ duration: 0.15 }}>{message.content}</motion.p>
              ))}</AnimatePresence>
            )}

            {sending && !hasStreamingReply ? <TypingRow bot={bot} /> : null}
            {error ? (
              <div className="conversation-error" role="alert">
                <AlertCircle size={18} />
                <p>{error}</p>
                <button className="button button-secondary button-sm" type="button" onClick={onReload}>
                  <RefreshCw size={14} />
                  重新载入对话
                </button>
              </div>
            ) : null}
            <div ref={endRef} aria-hidden="true" />
          </div>
        </div>
        {showScrollToBottom && !loading && messages.length > 0 ? (
          <button
            className="scroll-to-bottom"
            type="button"
            onClick={scrollToBottom}
            aria-label="回到底部"
            title="回到底部"
          >
            <ArrowDown size={18} strokeWidth={2.2} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="composer-dock">{composer}</div>
    </section></ImageLightboxScope>
  );
}
