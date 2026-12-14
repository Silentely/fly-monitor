import React, { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { t, type Locale } from '../../lib/i18n';
import { Modal } from '../ui';

export function AddChannelModal({
  open,
  onClose,
  locale,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  locale: Locale;
  submitting: boolean;
  onSubmit: (payload: {
    name: string;
    channelType: 'webhook' | 'telegram' | 'discord' | 'wecom' | 'in_app';
    config: Record<string, string>;
  }) => Promise<void>;
}) {
  const [chName, setChName] = useState('');
  const [chType, setChType] = useState<'webhook' | 'telegram' | 'discord' | 'wecom' | 'in_app'>('telegram');
  const [chUrl, setChUrl] = useState('');
  const [tgBotToken, setTgBotToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [showToken, setShowToken] = useState(false);
  const formId = useId();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const config: Record<string, string> =
      chType === 'telegram'
        ? { botToken: tgBotToken.trim(), chatId: tgChatId.trim() }
        : chType === 'in_app'
          ? {}
          : { webhookUrl: chUrl.trim() };
    await onSubmit({ name: chName.trim(), channelType: chType, config });
    setChName('');
    setChUrl('');
    setTgBotToken('');
    setTgChatId('');
    setShowToken(false);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t(locale, 'opsAddChannelBtn')}
      size="md"
      busy={submitting}
      dirty={Boolean(chName.trim() || chUrl.trim() || tgBotToken.trim() || tgChatId.trim())}
      dirtyHint={t(locale, 'discardChangesHint')}
      discardLabel={t(locale, 'discardBtn')}
      keepEditingLabel={t(locale, 'keepEditingBtn')}
      closeLabel={t(locale, 'close')}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {t(locale, 'cancel')}
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={submitting}>
            {submitting ? t(locale, 'submitting') : t(locale, 'opsAddChannelBtn')}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="form-grid">
          <div className="field">
            <label>{t(locale, 'opsChannelName')}</label>
            <input
              className="input"
              value={chName}
              onChange={(e) => setChName(e.target.value)}
              placeholder={t(locale, 'opsChannelNamePlaceholder')}
              required
            />
          </div>
          <div className="field">
            <label>{t(locale, 'opsChannelType')}</label>
            <select
              className="select"
              value={chType}
              onChange={(e) => setChType(e.target.value as typeof chType)}
            >
              <option value="telegram">{t(locale, 'channel_telegram')}</option>
              <option value="in_app">{t(locale, 'channel_in_app')}</option>
              <option value="webhook">{t(locale, 'channel_webhook')}</option>
              <option value="discord">{t(locale, 'channel_discord')}</option>
              <option value="wecom">{t(locale, 'channel_wecom')}</option>
            </select>
          </div>
        </div>

        {chType === 'telegram' ? (
          <>
            <div className="field">
              <label>{t(locale, 'opsTelegramBotToken')}</label>
              <div className="input-with-addon">
                <input
                  className="input mono"
                  type={showToken ? 'text' : 'password'}
                  value={tgBotToken}
                  onChange={(e) => setTgBotToken(e.target.value)}
                  placeholder="123456:ABC-DEF..."
                  required
                />
                <button
                  type="button"
                  className="input-addon-btn"
                  onClick={() => setShowToken((v) => !v)}
                  aria-label={showToken ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
                >
                  {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>
            <div className="field">
              <label>{t(locale, 'opsTelegramChatId')}</label>
              <input
                className="input mono"
                value={tgChatId}
                onChange={(e) => setTgChatId(e.target.value)}
                placeholder="-1001234567890"
                required
              />
            </div>
          </>
        ) : chType !== 'in_app' ? (
          <div className="field">
            <label>{t(locale, 'opsWebhookUrl')}</label>
            <input
              className="input mono"
              value={chUrl}
              onChange={(e) => setChUrl(e.target.value)}
              placeholder={t(locale, 'opsWebhookUrlPlaceholder')}
              required
            />
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

export function QuickTelegramModal({
  open,
  onClose,
  locale,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  locale: Locale;
  submitting: boolean;
  onSubmit: (payload: { name: string; botToken: string; chatId: string }) => Promise<void>;
}) {
  const [name, setName] = useState('Telegram Alerts');
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [showToken, setShowToken] = useState(false);
  const formId = useId();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSubmit({
      name: name.trim() || 'Telegram Alerts',
      botToken: token.trim(),
      chatId: chatId.trim(),
    });
    setToken('');
    setChatId('');
    setShowToken(false);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t(locale, 'opsQuickTgTitle')}
      description={t(locale, 'opsQuickTgDesc')}
      size="md"
      busy={submitting}
      closeLabel={t(locale, 'close')}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {t(locale, 'cancel')}
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={submitting}>
            {submitting ? t(locale, 'submitting') : t(locale, 'opsQuickTgSaveBtn')}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="field">
          <label>{t(locale, 'opsChannelName')}</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} required />
        </div>
        <div className="field">
          <label>{t(locale, 'opsTelegramBotToken')}</label>
          <div className="input-with-addon">
            <input
              className="input mono"
              type={showToken ? 'text' : 'password'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="123456:ABC-DEF..."
              required
            />
            <button
              type="button"
              className="input-addon-btn"
              onClick={() => setShowToken((v) => !v)}
              aria-label={showToken ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
            >
              {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>
        <div className="field">
          <label>{t(locale, 'opsTelegramChatId')}</label>
          <input
            className="input mono"
            value={chatId}
            onChange={(e) => setChatId(e.target.value)}
            placeholder="-1001234567890"
            required
          />
        </div>
      </form>
    </Modal>
  );
}
