import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, SlidersHorizontal, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import {
  adminErrorMessage,
  listLogicalModels,
} from '../lib/admin';
import type { BotAvatarShape, CreateBotInput, LogicalModelOption } from '../types';
import {
  BOT_AVATAR_CHOICES,
  BOT_AVATAR_COLORS,
  BotAvatar,
  botAvatarTypeFor,
  DEFAULT_BOT_AVATAR_TYPE,
} from './BotAvatar';
import { Modal } from './Modal';

interface CreateBotDialogProps {
  open: boolean;
  preview: boolean;
  editing?: {
    id: string;
    name: string;
    workspacePath: string;
    model: string;
    soul?: string;
    avatarType?: BotAvatarShape;
    avatarColor?: string;
  };
  onClose: () => void;
  onSubmit: (input: CreateBotInput) => Promise<void>;
}

export function CreateBotDialog({
  open,
  preview,
  editing,
  onClose,
  onSubmit,
}: CreateBotDialogProps) {
  const listId = useId();
  const advancedId = useId();
  const workspaceInputRef = useRef<HTMLInputElement>(null);
  const modelInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [model, setModel] = useState('default');
  const [soul, setSoul] = useState('');
  const [avatarType, setAvatarType] = useState<BotAvatarShape>(DEFAULT_BOT_AVATAR_TYPE);
  const [avatarColor, setAvatarColor] = useState<string>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [models, setModels] = useState<LogicalModelOption[]>([]);
  const [modelsNote, setModelsNote] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(undefined);
    setBusy(false);
    setName(editing?.name ?? '');
    setWorkspacePath(editing?.workspacePath ?? '');
    setModel(editing?.model ?? 'default');
    setSoul(editing?.soul ?? '');
    setAvatarType(editing ? editing.avatarType ?? botAvatarTypeFor(editing.id) : DEFAULT_BOT_AVATAR_TYPE);
    setAvatarColor(editing?.avatarColor);
    setAdvancedOpen(false);
    if (preview) {
      setModels([
        { id: 'default', displayName: 'default', enabled: true },
        { id: 'deepseek/deepseek-flash', displayName: 'DeepSeek Flash', enabled: true },
      ]);
      setModelsNote('预览模式不会写入 Gateway。');
      return;
    }
    let cancelled = false;
    setModels([]);
    setModelsNote(undefined);
    void listLogicalModels().then((result) => {
      if (cancelled) return;
      setModels(result);
    }).catch((loadError: unknown) => {
      if (cancelled) return;
      setModelsNote(adminErrorMessage(loadError));
    });
    return () => { cancelled = true; };
  }, [open, preview, editing]);

  const close = () => {
    if (!busy) onClose();
  };

  const previewBot = {
    id: editing?.id ?? 'create-bot-preview',
    name: name.trim() || '新 Bot',
    avatarType,
    ...(avatarColor ? { avatarColor } : {}),
  };

  return (
    <Modal
      open={open}
      title={editing ? '编辑 Bot' : '创建新 Bot'}
      showHeader={false}
      className="create-bot-modal"
      bodyClassName="create-bot-body"
      onClose={close}
    >
      <form
        className="create-bot-form"
        onSubmit={async (event) => {
          event.preventDefault();
          const trimmedName = name.trim();
          const trimmedPath = workspacePath.trim();
          const trimmedModel = model.trim();
          if (!trimmedName) {
            setError('请输入 Bot 名称。');
            return;
          }
          if (!trimmedPath.startsWith('/')) {
            setError('工作区路径必须是 Linux 绝对路径，例如 /home/you/qorkbot/workspaces/research。');
            setAdvancedOpen(true);
            requestAnimationFrame(() => workspaceInputRef.current?.focus());
            return;
          }
          if (!trimmedModel) {
            setError('请输入或选择逻辑模型 ID。');
            setAdvancedOpen(true);
            requestAnimationFrame(() => modelInputRef.current?.focus());
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            await onSubmit({
              name: trimmedName,
              workspacePath: trimmedPath,
              model: trimmedModel,
              ...(soul.trim() ? { soul: soul.trim() } : {}),
              avatarType,
              ...(avatarColor ? { avatarColor } : {}),
            });
            setName('');
            setWorkspacePath('');
            setModel('default');
            setSoul('');
            setAvatarType(DEFAULT_BOT_AVATAR_TYPE);
            setAvatarColor(undefined);
            setAdvancedOpen(false);
          } catch (createError) {
            setError(adminErrorMessage(createError));
            setBusy(false);
          }
        }}
      >
        <header className="create-bot-header">
          <span aria-hidden="true" />
          <h2>{editing ? '编辑 Bot' : '创建新 Bot'}</h2>
          <button
            className="icon-button modal-close create-bot-close"
            type="button"
            onClick={close}
            aria-label="关闭创建窗口"
            disabled={busy}
          >
            <X size={20} />
          </button>
        </header>

        <div className="create-bot-preview-stage">
          <BotAvatar bot={previewBot} size="xl" interactive={false} />
        </div>

        <label className="create-bot-name-field">
          <span className="visually-hidden">Bot 名称</span>
          <input
            data-autofocus
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="为 Bot 取个名字"
            maxLength={160}
            autoComplete="off"
            aria-invalid={error && !name.trim() ? true : undefined}
          />
        </label>

        <div
          className="create-bot-shape-grid"
          role="radiogroup"
          aria-label="Bot 头像形状"
        >
          {BOT_AVATAR_CHOICES.map((choice) => {
            const selected = choice.type === avatarType;
            return (
              <button
                key={choice.type}
                className={`create-bot-shape-option${selected ? ' is-selected' : ''}`}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={choice.label}
                title={choice.label}
                onClick={() => setAvatarType(choice.type)}
              >
                <BotAvatar
                  bot={{
                    id: `create-shape-${choice.type}`,
                    name: choice.label,
                    avatarType: choice.type,
                    ...(avatarColor ? { avatarColor } : {}),
                  }}
                  size="md"
                  paused
                  interactive={false}
                />
              </button>
            );
          })}
        </div>

        <div
          className="create-bot-color-grid"
          role="radiogroup"
          aria-label="Bot 头像颜色"
        >
          {BOT_AVATAR_COLORS.map((option) => {
            const selected = option.value === avatarColor;
            return (
              <button
                key={option.value ?? 'auto'}
                className={`create-bot-color-option${selected ? ' is-selected' : ''}`}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={option.label}
                title={option.label}
                onClick={() => setAvatarColor(option.value)}
              >
                <span
                  className={option.value ? undefined : 'is-auto'}
                  style={option.value ? { backgroundColor: option.value } : undefined}
                />
              </button>
            );
          })}
        </div>

        <section className={`create-bot-advanced${advancedOpen ? ' is-open' : ''}`}>
          <button
            className="create-bot-advanced-toggle"
            type="button"
            aria-expanded={advancedOpen}
            aria-controls={advancedId}
            onClick={() => setAdvancedOpen((current) => !current)}
          >
            <span className="create-bot-advanced-title">
              <SlidersHorizontal size={16} aria-hidden="true" />
              模型与工作区
            </span>
            <ChevronDown size={17} aria-hidden="true" />
          </button>

          <AnimatePresence initial={false}>
          {advancedOpen ? <motion.div
            id={advancedId}
            className="create-bot-advanced-content"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            style={{ overflow: 'hidden' }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">逻辑模型</span>
                <input
                  ref={modelInputRef}
                  type="text"
                  list={listId}
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="default"
                  autoComplete="off"
                  spellCheck={false}
                />
                <datalist id={listId}>
                  {models.filter((item) => item.enabled).map((item) => (
                    <option key={item.id} value={item.id}>{item.displayName ?? item.id}</option>
                  ))}
                </datalist>
              </label>

              <label className="field">
                <span className="field-label">工作区绝对路径</span>
                <input
                  ref={workspaceInputRef}
                  type="text"
                  value={workspacePath}
                  onChange={(event) => setWorkspacePath(event.target.value)}
                  placeholder="/home/you/qorkbot/workspaces/research"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
            </div>

            {modelsNote ? <p className="field-note">{modelsNote}</p> : null}

            <label className="field">
              <span className="field-label">
                人格与工作约定 <span className="field-optional">可选</span>
              </span>
              <textarea
                value={soul}
                onChange={(event) => setSoul(event.target.value)}
                placeholder="描述这个 Bot 应如何思考、沟通和取舍。"
                rows={3}
              />
            </label>
          </motion.div> : null}
          </AnimatePresence>
        </section>

        {error ? <p className="create-bot-error" role="alert">{error}</p> : null}

        <button
          className="create-bot-submit"
          type="submit"
          disabled={busy || !name.trim()}
        >
          {busy ? '正在保存…' : editing ? '保存修改' : '创建'}
        </button>
      </form>
    </Modal>
  );
}
