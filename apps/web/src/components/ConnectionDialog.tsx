import { useEffect, useState } from 'react';
import { Cloud, Wifi, WifiOff } from 'lucide-react';
import { currentOrigin, validateConnection } from '../lib/connection';
import { gatewayErrorMessage } from '../lib/format';
import type { ConnectionSettings } from '../types';
import { Modal } from './Modal';

interface ConnectionDialogProps {
  open: boolean;
  preview: boolean;
  current: ConnectionSettings | undefined;
  onClose: () => void;
  onConnect: (settings: ConnectionSettings) => Promise<void>;
  onDisconnect: () => void;
}

export function ConnectionDialog({
  open,
  preview,
  current,
  onClose,
  onConnect,
  onDisconnect,
}: ConnectionDialogProps) {
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? currentOrigin());
  const [apiKey, setApiKey] = useState(current?.apiKey ?? '');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setBaseUrl(current?.baseUrl ?? currentOrigin());
    setApiKey(current?.apiKey ?? '');
    setError(undefined);
    setBusy(false);
  }, [open, current]);

  const close = () => {
    if (!busy) onClose();
  };

  return (
    <Modal
      open={open}
      title={preview ? '连接真实 Gateway' : '连接 Gateway'}
      description="使用 Client API Key 读取可访问的 Bot 并提交对话。"
      size="sm"
      onClose={close}
    >
      <form
        className="dialog-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            await onConnect(validateConnection({ baseUrl, apiKey }));
          } catch (connectError) {
            setError(gatewayErrorMessage(connectError));
            setBusy(false);
          }
        }}
      >
        {preview ? (
          <div className="dialog-note">
            <Cloud size={17} />
            <p>当前是界面预览。连接会退出预览，并使用本次标签页中的连接信息重新载入应用。</p>
          </div>
        ) : null}

        <label className="field">
          <span className="field-label">Gateway 地址</span>
          <input
            data-autofocus
            type="url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="http://127.0.0.1:4317"
            autoComplete="off"
            spellCheck={false}
          />
          <span className="field-help">
            推荐保留为当前页面地址，由 Vite 将 <code>/api</code> 代理到 Gateway。
          </span>
        </label>

        <label className="field">
          <span className="field-label">Client API Key</span>
          <input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder="粘贴 Bearer API Key"
            autoComplete="off"
            spellCheck={false}
          />
          <span className="field-help">
            仅保存在当前标签页的 <code>sessionStorage</code>，关闭标签页后清除。
          </span>
        </label>

        {error ? <p className="form-error" role="alert">{error}</p> : null}

        <div className="dialog-actions">
          {current && !preview ? (
            <button className="button button-quiet danger-text" type="button" onClick={onDisconnect} disabled={busy}>
              <WifiOff size={15} />
              断开连接
            </button>
          ) : (
            <span />
          )}
          <div className="dialog-actions-right">
            <button className="button button-quiet" type="button" onClick={close} disabled={busy}>取消</button>
            <button className="button button-primary" type="submit" disabled={busy}>
              <Wifi size={16} />
              {busy ? '正在验证…' : '测试并连接'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
