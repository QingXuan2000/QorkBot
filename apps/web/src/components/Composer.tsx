import { useEffect, useRef } from 'react';
import {
  ArrowUp,
  FileText,
  Image as ImageIcon,
  Plus,
  Square,
  X,
} from 'lucide-react';
import { attachmentPreviewUrl, MAX_ATTACHMENT_COUNT } from '../lib/attachments';
import { formatBytes } from '../lib/format';
import type { Bot, PendingAttachment } from '../types';

interface ComposerProps {
  bot: Bot;
  value: string;
  attachments: PendingAttachment[];
  attachmentsBusy: boolean;
  sending: boolean;
  queued?: Array<{ id: string; text: string }>;
  disabledReason?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
}

export function Composer({
  bot,
  value,
  attachments,
  attachmentsBusy,
  sending,
  queued = [],
  disabledReason,
  onChange,
  onSubmit,
  onStop,
  onAddFiles,
  onRemoveAttachment,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const writable = !disabledReason;
  const canSubmit = writable && !attachmentsBusy && (value.trim().length > 0 || attachments.length > 0);
  const showStop = sending && !canSubmit;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 28), 200)}px`;
  }, [value]);

  const submit = () => {
    if (canSubmit) onSubmit();
  };

  return (
    <div className="composer-wrap">
      <form
        className="composer"
        data-disabled={!writable}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {queued.length > 0 && (
          <div className="composer-queued" aria-label="已发送的后续消息">
            {queued.map(item => <div key={item.id}><span>已发送 · 等待处理</span> {item.text}</div>)}
          </div>
        )}
        {attachments.length > 0 ? (
          <div className="composer-attachments" aria-label="待发送附件">
            {attachments.map((attachment) => {
              const preview = attachmentPreviewUrl(attachment);
              return (
                <div className="attachment-chip" key={attachment.id}>
                  {preview ? (
                    <img src={preview} alt="" className="attachment-thumb" />
                  ) : (
                    <span className="attachment-file-icon"><FileText size={16} /></span>
                  )}
                  <span className="attachment-copy">
                    <span className="attachment-name">{attachment.name}</span>
                    <span className="attachment-size">{formatBytes(attachment.size)}</span>
                  </span>
                  <button
                    className="attachment-remove"
                    type="button"
                    onClick={() => onRemoveAttachment(attachment.id)}
                    aria-label={`移除附件 ${attachment.name}`}
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="composer-row">
          <textarea
            ref={textareaRef}
            className="composer-input"
            value={value}
            rows={1}
            maxLength={32_768}
            disabled={!writable}
            placeholder={disabledReason ?? `发送消息给 ${bot.name}…`}
            aria-label={`发送消息给 ${bot.name}`}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />

          <div className="composer-actions">
            <input
              ref={fileInputRef}
              className="visually-hidden"
              type="file"
              multiple
              tabIndex={-1}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                if (files.length) onAddFiles(files);
              }}
            />
            {value.length > 30_000 ? (
              <span className="composer-count">{value.length.toLocaleString('zh-CN')} / 32,768</span>
            ) : null}
            {attachmentsBusy ? (
              <span className="composer-reading">
                <ImageIcon size={14} />
                正在读取附件
              </span>
            ) : null}
            <button
              className="composer-icon-button"
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={!writable || attachmentsBusy || attachments.length >= MAX_ATTACHMENT_COUNT}
              aria-label="添加文件"
              title="添加文件（单个不超过 3 MB）"
            >
              <Plus size={18} />
            </button>
            <button className={`composer-send${showStop ? ' is-stop' : ''}`}
              type={showStop ? 'button' : 'submit'} onClick={showStop ? onStop : undefined}
              disabled={!showStop && !canSubmit}
              aria-label={showStop ? '停止生成' : '发送消息'} title={showStop ? '停止生成' : '发送消息'}>
              {showStop ? <Square size={14} fill="currentColor" /> : <ArrowUp size={18} strokeWidth={2.4} />}
            </button>
          </div>
        </div>
        {disabledReason ? <span className="composer-disabled-note">{disabledReason}</span> : null}
      </form>
    </div>
  );
}
