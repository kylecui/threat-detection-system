import { ClockCircleOutlined } from '@ant-design/icons';
import { Button, Input, Popover, Space } from 'antd';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTimezone } from '@/contexts/TimezoneContext';
import { formatTimeZoneOffset, getBrowserTimeZone, isValidTimeZone } from '@/utils/timezone';

const presets = [
  'UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London',
  'Europe/Berlin', 'America/New_York', 'America/Los_Angeles',
];

export default function TimezoneSwitcher({ withinOverlay = false }: { withinOverlay?: boolean }) {
  const { t } = useTranslation();
  const { preference, timezone, setPreference } = useTimezone();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [now, setNow] = useState(Date.now);
  const id = useId();

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const browserZone = getBrowserTimeZone();
  const offset = (zone: string) => formatTimeZoneOffset(zone, now);
  const select = (zone: string) => {
    setPreference(zone);
    setOpen(false);
    setCustom('');
    setInvalid(false);
  };
  const label = t('app.timezone.switch', { timezone });
  const content = (
    <div id={id} className="tds-timezone-menu" role="dialog" aria-label={t('app.timezone.label')}
      onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
      <div className="tds-timezone-menu__options">
        <Button block type="text" aria-pressed={preference === 'auto'} onClick={() => select('auto')}>
          {t('app.timezone.auto', { timezone: browserZone, offset: offset(browserZone) })}
        </Button>
        {presets.map(zone => (
          <Button key={zone} block type="text" aria-pressed={preference === zone} onClick={() => select(zone)}>
            {zone} <span>{zone === 'UTC' ? 'UTC+0' : offset(zone)}</span>
          </Button>
        ))}
      </div>
      <form onSubmit={event => {
        event.preventDefault();
        const candidate = custom.trim();
        if (isValidTimeZone(candidate)) select(candidate);
        else setInvalid(true);
      }}>
        <Space.Compact block>
          <Input value={custom} onChange={event => { setCustom(event.target.value); setInvalid(false); }}
            aria-label={t('app.timezone.custom')} aria-invalid={invalid}
            aria-describedby={invalid ? `${id}-error` : undefined}
            placeholder="Europe/Paris" status={invalid ? 'error' : undefined} />
          <Button htmlType="submit">{t('app.timezone.apply')}</Button>
        </Space.Compact>
        {invalid && <div id={`${id}-error`} role="alert" className="tds-timezone-menu__error">
          {t('app.timezone.invalid')}
        </div>}
      </form>
    </div>
  );

  return (
    <Popover trigger="click" placement="bottomRight" align={{ overflow: { shiftX: true, adjustY: true } }}
      open={open} content={content}
      getPopupContainer={withinOverlay ? trigger => trigger.parentElement ?? document.body : undefined}
      onOpenChange={next => { setOpen(next); if (next) setNow(Date.now()); }}>
      <Button type="text" className="tds-timezone-button" icon={<ClockCircleOutlined aria-hidden="true" />}
        aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
        {offset(timezone)}
      </Button>
    </Popover>
  );
}
