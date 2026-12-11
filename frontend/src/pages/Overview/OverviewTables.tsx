import { Table, type TableProps } from 'antd';
import type { ThreatAssessment, TopAttacker } from '@/types';

export function OverviewThreatTable(props: TableProps<ThreatAssessment>) {
  return <Table<ThreatAssessment> {...props} />;
}

export function OverviewAttackerTable(props: TableProps<TopAttacker>) {
  return <Table<TopAttacker> {...props} />;
}
