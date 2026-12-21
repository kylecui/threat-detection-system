import HostMacLink from '@/components/HostMacLink';
import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { useLatestRead } from '@/hooks/useLatestRead';
import type { CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Button,
  Divider,
  Segmented,
  Space,
  Tag,
  Tooltip,
  message,
} from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import type {
  Statistics,
  ThreatAssessment,
  ThreatTrendPoint,
  TopAttacker,
  NonPortProtocolDistribution,
} from '@/types';
import { ThreatLevel } from '@/types';
import threatService from '@/services/threat';
import { useScope } from '@/contexts/ScopeContext';
import EmptyState from '@/components/EmptyState';
import type { PortDistributionDatum } from '@/components/ui/PortDistributionChart';
import NetworkIdentifier from '@/components/NetworkIdentifier';
import DateTimeText from '@/components/DateTimeText';
import { useTheme } from '@/contexts/ThemeContext';
import { useTimezone } from '@/contexts/TimezoneContext';
import { toTrendChartData } from './trend';
import './overview.css';

const OverviewThreatTable = lazy(() => import('./OverviewTables').then(
  ({ OverviewThreatTable }) => ({ default: OverviewThreatTable }),
));
const OverviewAttackerTable = lazy(() => import('./OverviewTables').then(
  ({ OverviewAttackerTable }) => ({ default: OverviewAttackerTable }),
));
const PortDistributionChart = lazy(() => import('@/components/ui/PortDistributionChart'));
const Line = lazy(() => import('@ant-design/charts').then(({ Line }) => ({ default: Line })));
const Pie = lazy(() => import('@ant-design/charts').then(({ Pie }) => ({ default: Pie })));

const HOURS_MAP: Record<string, number> = {
  '24h': 24,
  '7d': 168,
  '30d': 720,
};

const trendColorFallback = {
  light: { axis: '#687988', line: '#dce4e9' },
  dark: { axis: 'rgba(225, 236, 244, 0.66)', line: '#2a394a' },
};

const Overview = () => {
  const { t } = useTranslation();
  const { timezone } = useTimezone();
  const { isDarkMode } = useTheme();
  const theme = isDarkMode ? 'dark' : 'light';
  const [resolvedTrendColors, setResolvedTrendColors] = useState<
    { theme: typeof theme; axis: string; line: string }
  >();
  const { axis: trendAxisColor, line: trendLineColor } =
    resolvedTrendColors?.theme === theme ? resolvedTrendColors : trendColorFallback[theme];
  const navigate = useNavigate();
  const {
    effectiveCustomerId: customerId,
    tenantId,
    initialized,
  } = useScope();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [generatedAt, setGeneratedAt] = useState<string>();
  const [statistics, setStatistics] = useState<Statistics | null>(null);
  const [trend, setTrend] = useState<{ points: ThreatTrendPoint[]; hours: number }>();
  const [portData, setPortData] = useState<PortDistributionDatum[]>([]);
  const [nonPortProtocols, setNonPortProtocols] = useState<
    NonPortProtocolDistribution[]
  >([]);
  const [topAttackers, setTopAttackers] = useState<TopAttacker[]>([]);
  const [recentThreats, setRecentThreats] = useState<ThreatAssessment[]>([]);
  const [trendRange, setTrendRange] = useState<string>('24h');
  const [chartsReady, setChartsReady] = useState(false);
  const trendData = useMemo(
    () => toTrendChartData(trend?.points, trend?.hours ?? 24, t('overview.threatCount'), timezone),
    [trend, t, timezone],
  );
  const hasSummary = statistics !== null;
  const { start: startRead, cancel: cancelRead } = useLatestRead();
  const loadedScope = useRef<string>();

  const loadData = useCallback(async () => {
    const signal = startRead();
    let displayed = false;
    try {
      const scope = JSON.stringify([customerId, tenantId]);
      const scopeChanged = loadedScope.current !== scope;
      const hours = HOURS_MAP[trendRange];
      if (scopeChanged) setLoading(true);
      else setRefreshing(true);

      if (scopeChanged || (!customerId && !tenantId)) {
        setGeneratedAt(undefined);
        setStatistics(null);
        setTrend(undefined);
        setPortData([]);
        setNonPortProtocols([]);
        setTopAttackers([]);
        setRecentThreats([]);
        setLoadError(false);
      }
      if (!customerId && !tenantId) return;

      const apply = (snapshot: Awaited<ReturnType<typeof threatService.getOverviewSnapshot>>) => {
        if (signal.aborted) return;
        loadedScope.current = scope;
        displayed = true;
        setLoading(false);
        const {
          generatedAt: snapshotGeneratedAt,
          statistics: stats,
          trend,
          portDistribution: ports,
          nonPortProtocols: protocols,
          topAttackers: attackers,
          recentThreats: recent,
        } = snapshot;

        setGeneratedAt(snapshotGeneratedAt);
        setStatistics(stats || null);
        setRecentThreats(recent || []);
        setLoadError(false);

        setTrend({ points: trend ?? [], hours });

        const formattedPorts = (ports || []).map((item) => {
          const port = Number(item.port);
          const validPort = Number.isInteger(port) && port >= 1 && port <= 65535;
          const service = validPort && item.portName ? item.portName : undefined;
          return {
            port: validPort ? port : 0,
            label: validPort
              ? `${port}${service ? ` / ${service}` : ''}`
              : t('overview.invalidPort'),
            service,
            count: Number(item.count || 0),
            percentage: Number(item.percentage || 0),
          };
        });
        setPortData(
          formattedPorts
            .sort((left, right) => right.count - left.count || left.port - right.port)
            .slice(0, 15),
        );
        setNonPortProtocols(protocols || []);
        setTopAttackers(attackers || []);
      };
      apply(await threatService.getOverviewSnapshot({ customerId, tenantId, hours }, apply, signal));
    } catch (error) {
      if (signal.aborted || displayed) return;
      setLoadError(true);
      console.error('Failed to load overview data:', error);
      message.error(t('overview.messageLoadFailed'));
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [customerId, tenantId, trendRange, startRead, t]);

  useEffect(() => {
    // Read after ThemeProvider's effect has applied data-theme to the root.
    const frame = requestAnimationFrame(() => {
      const style = getComputedStyle(document.documentElement);
      const color = (property: string, fallback: string) => {
        const value = style.getPropertyValue(property).trim();
        return value && !value.includes('var(') && (globalThis.CSS?.supports?.('color', value) ?? true)
          ? value
          : fallback;
      };
      const fallback = trendColorFallback[theme];
      setResolvedTrendColors({
        theme,
        axis: color('--chart-axis', fallback.axis),
        line: color('--line-color', fallback.line),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [theme]);

  useEffect(() => {
    if (!initialized) return;
    loadData();
    const interval = setInterval(loadData, 30000);
    return () => {
      clearInterval(interval);
      cancelRead();
    };
  }, [initialized, loadData, cancelRead]);

  useEffect(() => {
    if (!hasSummary || chartsReady) return;
    // Give the summary a paint before mounting any lazy chart.
    let chartFrame = 0;
    const summaryFrame = requestAnimationFrame(() => {
      chartFrame = requestAnimationFrame(() => setChartsReady(true));
    });
    return () => {
      cancelAnimationFrame(summaryFrame);
      cancelAnimationFrame(chartFrame);
    };
  }, [hasSummary, chartsReady]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() === 'r' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const target = event.target as HTMLElement;
        if (
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable
        ) {
          return;
        }
        void loadData();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [loadData]);

  const getThreatLevelTag = (level: ThreatLevel | string) => {
    const normalizedLevel = String(level || ThreatLevel.INFO).toLowerCase();
    return (
      <span
        className={`tds-overview__threat-level tds-overview__threat-level--${normalizedLevel}`}
      >
        {level}
      </span>
    );
  };

  const levelDistData = statistics
    ? [
        { level: 'CRITICAL', count: statistics.criticalCount, color: '#cf1322' },
        { level: 'HIGH', count: statistics.highCount, color: '#d97706' },
        { level: 'MEDIUM', count: statistics.mediumCount, color: '#ca8a04' },
        { level: 'LOW', count: statistics.lowCount, color: '#168f83' },
        { level: 'INFO', count: statistics.infoCount, color: '#7b8792' },
      ].filter((item) => item.count > 0)
    : [];

  const rangeLabel =
    trendRange === '24h'
      ? t('overview.range24h')
      : trendRange === '7d'
        ? t('overview.range7d')
        : t('overview.range30d');

  const trendConfig = useMemo(() => {
    const labels = new Map(trendData.map((point) => [point.instant, point.time]));
    const stride = Math.max(1, Math.ceil(trendData.length / 6));
    const visible = new Set(trendData.filter((_, index) =>
      index === trendData.length - 1 || index % stride === 0).map((point) => point.instant));
    return {
      data: trendData,
      xField: 'instant',
      yField: 'value',
      smooth: false,
      point: false,
      color: '#168f83',
      lineStyle: { lineWidth: 2 },
      legend: false as const,
      tooltip: { title: 'time', items: [{ field: 'value', name: t('overview.threatCount') }] },
      axis: {
        x: {
          title: false, tick: false, lineStroke: trendLineColor,
          labelAutoHide: true, labelAutoRotate: false, labelFill: trendAxisColor, labelFontSize: 11,
          labelFormatter: (instant: string) => visible.has(instant) ? labels.get(instant) ?? '' : '',
        },
        y: {
          title: false, tickCount: 5, grid: true, gridStroke: trendLineColor,
          gridLineDash: [3, 5], labelFill: trendAxisColor, labelFontSize: 11,
        },
      },
    };
  }, [trendData, t, trendAxisColor, trendLineColor]);

  const levelPieConfig = {
    data: levelDistData,
    angleField: 'count',
    colorField: 'level',
    radius: 0.84,
    innerRadius: 0.72,
    label: false as const,
    legend: false as const,
    scale: {
      color: { range: levelDistData.map((item) => item.color) },
    },
  };

  const detectionWindowLabel = (tier?: number) => {
    if (tier === 1) return t('overview.tier1Window');
    if (tier === 2) return t('overview.tier2Window');
    if (tier === 3) return t('overview.tier3Window');
    return t('common.unknown');
  };

  const recentColumns = [
    {
      title: t('overview.assessmentTime'),
      dataIndex: 'assessmentTime',
      key: 'assessmentTime',
      render: (time: string) => <DateTimeText value={time} />,
      width: 180,
      align: 'center' as const,
    },
    {
      title: t('overview.attackMac'),
      dataIndex: 'attackMac',
      key: 'attackMac',
      width: 192,
      align: 'center' as const,
      render: (mac: string) => <HostMacLink mac={mac} />,
    },
    {
      title: t('overview.threatLevel'),
      dataIndex: 'threatLevel',
      key: 'threatLevel',
      render: (level: ThreatLevel) => getThreatLevelTag(level),
      width: 104,
      align: 'center' as const,
    },
    {
      title: t('overview.detectionWindow'),
      dataIndex: 'detectionTier',
      key: 'detectionTier',
      render: (tier?: number) => (
        <Tooltip title={t('overview.detectionWindowHelp')}>
          <Tag>{detectionWindowLabel(tier)}</Tag>
        </Tooltip>
      ),
      width: 164,
      align: 'center' as const,
    },
    {
      title: t('overview.threatScore'),
      dataIndex: 'threatScore',
      key: 'threatScore',
      render: (score: number) => score?.toFixed(2) || 'N/A',
      width: 104,
      align: 'center' as const,
    },
    {
      title: t('overview.attackCount'),
      dataIndex: 'attackCount',
      key: 'attackCount',
      width: 104,
      align: 'center' as const,
    },
    {
      title: t('overview.uniqueIps'),
      dataIndex: 'uniqueIps',
      key: 'uniqueIps',
      width: 96,
      align: 'center' as const,
    },
    {
      title: t('overview.uniquePorts'),
      dataIndex: 'uniquePorts',
      key: 'uniquePorts',
      width: 104,
      align: 'center' as const,
    },
  ];

  const attackerColumns = [
    {
      title: t('overview.rank'),
      key: 'rank',
      width: 56,
      align: 'center' as const,
      render: (_: unknown, __: unknown, index: number) => `#${index + 1}`,
    },
    {
      title: t('overview.attackMac'),
      dataIndex: 'attackMac',
      key: 'attackMac',
      width: 192,
      align: 'center' as const,
      render: (mac: string) => <HostMacLink mac={mac} />,
    },
    {
      title: t('overview.attackIp'),
      dataIndex: 'attackIp',
      key: 'attackIp',
      width: 148,
      align: 'center' as const,
      render: (ip: string) => <NetworkIdentifier value={ip} kind="ip" />,
    },
    {
      title: t('overview.attackCount'),
      dataIndex: 'totalCount',
      key: 'totalCount',
      width: 120,
      align: 'center' as const,
      sorter: (a: TopAttacker, b: TopAttacker) => a.totalCount - b.totalCount,
    },
    {
      title: t('overview.maxThreatScore'),
      dataIndex: 'maxThreatScore',
      key: 'maxThreatScore',
      width: 148,
      align: 'center' as const,
      render: (score: number) => (
        <span
          className={
            score > 200
              ? 'tds-overview__score tds-overview__score--critical'
              : score > 100
                ? 'tds-overview__score tds-overview__score--high'
                : 'tds-overview__score'
          }
        >
          {score?.toFixed(2)}
        </span>
      ),
      sorter: (a: TopAttacker, b: TopAttacker) =>
        a.maxThreatScore - b.maxThreatScore,
    },
    {
      title: t('overview.maxThreatLevel'),
      dataIndex: 'maxThreatLevel',
      key: 'maxThreatLevel',
      width: 128,
      align: 'center' as const,
      render: (level: string) => getThreatLevelTag(level),
    },
  ];

  const toolbar = (
    <div className="tds-overview__toolbar">
      <Segmented
        className="tds-overview__range"
        value={trendRange}
        onChange={(value) => setTrendRange(value as string)}
        aria-label={t('overview.threatTrend')}
        options={[
          { label: t('overview.range24h'), value: '24h' },
          { label: t('overview.range7d'), value: '7d' },
          { label: t('overview.range30d'), value: '30d' },
        ]}
      />
      <div className="tds-overview__toolbar-actions">
        {generatedAt ? (
          <DateTimeText value={generatedAt} className="tds-overview__freshness">
            {(time) => t('overview.lastUpdated', { time })}
          </DateTimeText>
        ) : null}
        <Button
          loading={refreshing}
          disabled={!initialized || (!customerId && !tenantId)}
          aria-label={t('overview.refreshAria')}
          icon={<ReloadOutlined />}
          onClick={loadData}
        >
          {t('common.refresh')}
        </Button>
      </div>
    </div>
  );

  if (loading) {
    return (
      <div
        className="tds-overview tds-overview--loading"
        aria-busy="true"
        aria-label={t('overview.loading')}
      >
        {toolbar}
        <div className="tds-overview__posture-strip">
          {[1, 2, 3, 4].map((item) => (
            <div className="tds-overview__posture-item" key={item}>
              <span className="tds-overview__skeleton tds-overview__skeleton--label" />
              <span className="tds-overview__skeleton tds-overview__skeleton--value" />
            </div>
          ))}
        </div>
        <div className="tds-overview__analysis-grid">
          <div className="tds-overview__panel tds-overview__loading-panel" />
          <div className="tds-overview__panel tds-overview__loading-panel" />
        </div>
      </div>
    );
  }

  return (
    <div className="tds-overview">
      {toolbar}

      {loadError ? (
        <div className="tds-overview__error" role="alert">
          <span>{t('overview.inlineLoadFailed')}</span>
          <Button type="link" onClick={loadData}>
            {t('overview.retry')}
          </Button>
        </div>
      ) : null}

      <section
        className="tds-overview__posture-strip"
        aria-label={t('overview.threatLevelDistribution')}
      >
        <article className="tds-overview__posture-item tds-overview__posture-item--lead">
          <span>{t('overview.totalThreats')}</span>
          <strong>{Number(statistics?.totalCount || 0).toLocaleString()}</strong>
        </article>
        <article className="tds-overview__posture-item">
          <span>{t('overview.criticalThreats')}</span>
          <strong className="tds-overview__value--critical">
            {Number(statistics?.criticalCount || 0).toLocaleString()}
          </strong>
        </article>
        <article className="tds-overview__posture-item">
          <span>{t('overview.highThreats')}</span>
          <strong className="tds-overview__value--high">
            {Number(statistics?.highCount || 0).toLocaleString()}
          </strong>
        </article>
        <article className="tds-overview__posture-item">
          <span>{t('overview.mediumThreats')}</span>
          <strong className="tds-overview__value--medium">
            {Number(statistics?.mediumCount || 0).toLocaleString()}
          </strong>
        </article>
      </section>

      <div className="tds-overview__analysis-grid">
        <section
          className="tds-overview__panel tds-overview__panel--trend"
          aria-labelledby="overview-trend-title"
        >
          <header className="tds-overview__panel-header">
            <div>
              <h2 id="overview-trend-title">{t('overview.threatTrend')}</h2>
              <span>{rangeLabel}</span>
            </div>
          </header>
          <div className="tds-overview__panel-body tds-overview__chart-body">
            {trendData.length > 0 ? (
              <div role="img" aria-label={t('overview.trendChartAria')}>
                {chartsReady ? (
                  <Suspense fallback={<div style={{ height: 240 }} />}><Line {...trendConfig} height={240} /></Suspense>
                ) : <div style={{ height: 240 }} />}
              </div>
            ) : (
              <EmptyState
                description={t('overview.noTrendData')}
                image="simple"
              />
            )}
          </div>
        </section>

        <section
          className="tds-overview__panel tds-overview__panel--levels"
          aria-labelledby="overview-level-title"
        >
          <header className="tds-overview__panel-header">
            <h2 id="overview-level-title">
              {t('overview.threatLevelDistribution')}
            </h2>
          </header>
          <div className="tds-overview__level-layout">
            {levelDistData.length > 0 ? (
              <>
                <div
                  className="tds-overview__level-chart"
                  role="img"
                  aria-label={t('overview.levelChartAria')}
                >
                  {chartsReady ? (
                    <Suspense fallback={<div style={{ height: 190 }} />}><Pie {...levelPieConfig} height={190} /></Suspense>
                  ) : <div style={{ height: 190 }} />}
                </div>
                <ul className="tds-overview__severity-list">
                  {levelDistData.map((item) => (
                    <li
                      key={item.level}
                      style={
                        {
                          '--severity-color': item.color,
                        } as CSSProperties
                      }
                    >
                      <span className="tds-overview__severity-name">
                        <i aria-hidden="true" />
                        {item.level}
                      </span>
                      <strong>{item.count.toLocaleString()}</strong>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <EmptyState image="simple" />
            )}
          </div>
        </section>
      </div>

      <section
        className="tds-overview__panel tds-overview__panel--table"
        aria-labelledby="overview-latest-title"
      >
        <header className="tds-overview__panel-header">
          <h2 id="overview-latest-title">{t('overview.latestThreats')}</h2>
          <Button
            type="link"
            aria-label={t('overview.viewAllAria')}
            onClick={() => navigate('/investigate/threats')}
          >
            {t('overview.viewAll')} &rarr;
          </Button>
        </header>
        <div className="tds-overview__desktop-table">
          <Suspense fallback={<div style={{ minHeight: 120 }} />}>
            <OverviewThreatTable
              columns={recentColumns}
              dataSource={recentThreats}
              rowKey="id"
              pagination={false}
              size="small"
              tableLayout="fixed"
              scroll={{ x: 1048 }}
            />
          </Suspense>
        </div>
        <div className="tds-overview__mobile-list">
          {recentThreats.length > 0 ? (
            recentThreats.map((threat) => (
              <article className="tds-overview__mobile-row" key={threat.id}>
                <div className="tds-overview__mobile-row-primary">
                  <HostMacLink mac={threat.attackMac} customer={threat.customerId} />
                  {getThreatLevelTag(threat.threatLevel)}
                </div>
                <DateTimeText value={threat.assessmentTime} />
                <dl>
                  <div>
                    <dt>{t('overview.detectionWindow')}</dt>
                    <dd>{detectionWindowLabel(threat.detectionTier)}</dd>
                  </div>
                  <div>
                    <dt>{t('overview.threatScore')}</dt>
                    <dd>{threat.threatScore?.toFixed(2) || 'N/A'}</dd>
                  </div>
                  <div>
                    <dt>{t('overview.attackCount')}</dt>
                    <dd>{threat.attackCount}</dd>
                  </div>
                  <div>
                    <dt>{t('overview.uniqueIps')}</dt>
                    <dd>{threat.uniqueIps}</dd>
                  </div>
                  <div>
                    <dt>{t('overview.uniquePorts')}</dt>
                    <dd>{threat.uniquePorts}</dd>
                  </div>
                </dl>
              </article>
            ))
          ) : (
            <EmptyState image="simple" />
          )}
        </div>
      </section>

      <div className="tds-overview__secondary-grid">
        <section
          className="tds-overview__panel"
          aria-labelledby="overview-port-title"
        >
          <header className="tds-overview__panel-header">
            <h2 id="overview-port-title">
              {t('overview.portDistributionTop15')}
            </h2>
          </header>
          <div className="tds-overview__panel-body">
            {portData.length > 0 && !chartsReady && <div style={{ minHeight: 220 }} />}
            {portData.length > 0 && chartsReady && (
              <Suspense fallback={<div style={{ minHeight: 220 }} />}>
                <PortDistributionChart
                  data={portData}
                  labels={{
                    port: t('overview.port'),
                    service: t('overview.service'),
                    attackCount: t('overview.attackCount'),
                    percentage: t('overview.percentage'),
                    unknownService: t('overview.unknownService'),
                  }}
                  ariaLabel={t('overview.portChartAria')}
                />
              </Suspense>
            )}
            {portData.length === 0 && <EmptyState image="simple" />}
            {nonPortProtocols.length > 0 ? (
              <>
                <Divider className="tds-overview__protocol-divider" />
                <Space wrap aria-label={t('overview.nonPortProtocols')}>
                  <Tooltip title={t('overview.nonPortProtocolsHelp')}>
                    <span className="tds-overview__protocol-label">
                      {t('overview.nonPortProtocols')}:
                    </span>
                  </Tooltip>
                  {nonPortProtocols.map((item) => (
                    <Tag
                      key={item.protocol}
                      color={
                        item.protocol === 'PORT_ANOMALY' ? 'warning' : 'default'
                      }
                    >
                      {t('overview.nonPortProtocolValue', {
                        protocol:
                          item.protocol === 'PORT_ANOMALY'
                            ? t('overview.portAnomaly')
                            : item.protocol === 'OTHER'
                              ? t('overview.otherProtocol')
                              : item.protocol,
                        count: Number(item.count).toLocaleString(),
                      })}
                    </Tag>
                  ))}
                </Space>
              </>
            ) : null}
          </div>
        </section>

        <section
          className="tds-overview__panel tds-overview__panel--table"
          aria-labelledby="overview-attackers-title"
        >
          <header className="tds-overview__panel-header">
            <h2 id="overview-attackers-title">{t('overview.topAttackers')}</h2>
          </header>
          <div className="tds-overview__desktop-table">
            <Suspense fallback={<div style={{ minHeight: 120 }} />}>
              <OverviewAttackerTable
                columns={attackerColumns}
                dataSource={topAttackers}
                rowKey="attackMac"
                pagination={false}
                size="small"
                tableLayout="fixed"
                scroll={{ x: 792 }}
              />
            </Suspense>
          </div>
          <div className="tds-overview__mobile-list">
            {topAttackers.length > 0 ? (
              topAttackers.map((attacker, index) => (
                <article
                  className="tds-overview__mobile-row"
                  key={attacker.attackMac}
                >
                  <div className="tds-overview__mobile-row-primary">
                    <span className="tds-overview__rank">#{index + 1}</span>
                    <HostMacLink mac={attacker.attackMac} />
                    {getThreatLevelTag(attacker.maxThreatLevel)}
                  </div>
                  <NetworkIdentifier value={attacker.attackIp} kind="ip" />
                  <dl>
                    <div>
                      <dt>{t('overview.attackCount')}</dt>
                      <dd>{attacker.totalCount.toLocaleString()}</dd>
                    </div>
                    <div>
                      <dt>{t('overview.maxThreatScore')}</dt>
                      <dd>{attacker.maxThreatScore.toFixed(2)}</dd>
                    </div>
                  </dl>
                </article>
              ))
            ) : (
              <EmptyState image="simple" />
            )}
          </div>
        </section>
      </div>
    </div>
  );
};

export default Overview;
