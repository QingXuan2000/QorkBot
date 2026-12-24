import { ChevronDown } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';

interface SettingsSectionProps {
  title: string;
  description?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

export function SettingsSection({
  title,
  description,
  meta,
  actions,
  children,
}: SettingsSectionProps) {
  const headingId = useId();
  return (
    <section className="settings-section-block" aria-labelledby={headingId}>
      <header className="settings-section-header">
        <div className="settings-section-copy">
          <div className="settings-section-title-row">
            <h3 id={headingId}>{title}</h3>
            {meta ? <span className="settings-section-meta">{meta}</span> : null}
          </div>
          {description ? <p>{description}</p> : null}
        </div>
        {actions ? <div className="settings-section-actions">{actions}</div> : null}
      </header>
      <div className="settings-section-content">{children}</div>
    </section>
  );
}

interface SettingsRowProps {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
}

/** A compact setting with its control aligned to the trailing edge. */
export function SettingsRow({ title, description, children }: SettingsRowProps) {
  return (
    <div className="settings-row">
      <div className="settings-row-copy">
        <div className="settings-row-title">{title}</div>
        {description ? <div className="settings-row-description">{description}</div> : null}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

interface SettingsDisclosureProps {
  title: string;
  description?: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}

export function SettingsDisclosure({ title, description, meta, defaultOpen = false, children }: SettingsDisclosureProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details className="settings-disclosure-card" open={open}
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="settings-disclosure-summary">
        <span className="settings-disclosure-copy">
          <strong>{title}</strong>
          {description ? <small>{description}</small> : null}
        </span>
        {meta ? <span className="settings-disclosure-meta">{meta}</span> : null}
        <ChevronDown className="settings-disclosure-chevron" size={16} aria-hidden="true" />
      </summary>
      <div className="settings-disclosure-body">{children}</div>
    </details>
  );
}
