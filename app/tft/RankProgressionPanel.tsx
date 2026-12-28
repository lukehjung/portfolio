'use client';

import React, { useState } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import {
  DIVISION_ORDER,
  RankHistoryReport,
  RankState,
  TIER_ORDER,
  formatShortRank,
  normalizeRankState,
  totalLpToRank,
} from './rankTracker';

interface RankProgressionPanelProps {
  report: RankHistoryReport;
  simulating?: boolean;
  onSimulateStartRank: (startRank: RankState | null) => void;
}

const SIM_TIERS = [...TIER_ORDER, 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const APEX_SET = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);

function formatDelta(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val} ${unit}`;
}

export default function RankProgressionPanel({
  report,
  simulating = false,
  onSimulateStartRank,
}: RankProgressionPanelProps) {
  const [showSimulator, setShowSimulator] = useState(false);
  const [showAllRows, setShowAllRows] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [simTier, setSimTier] = useState<string>(report.startingRank?.tier || 'GOLD');
  const [simDivision, setSimDivision] = useState<string>(report.startingRank?.division || 'IV');
  const [simLp, setSimLp] = useState<string>(String(report.startingRank?.lp ?? 0));

  const log = report.matchLog || [];
  if (log.length === 0) return null;

  const hasRankTrack = log.some((e) => e.rankAfter !== null);
  const unit = hasRankTrack ? 'LP' : 'Elo';
  const isApex = APEX_SET.has(simTier);

  const chartData = log.map((entry, idx) => {
    const value = hasRankTrack ? (entry.rankAfter?.totalLp ?? entry.ratingAfter) : entry.ratingAfter;
    const dateLabel = entry.playedAt
      ? new Date(entry.playedAt).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })
      : `#${idx + 1}`;
    return {
      index: idx + 1,
      label: dateLabel,
      value,
      matchId: entry.matchId,
      placement: entry.placement,
      source: entry.source,
      batchSize: entry.batchSize,
      lpDelta: entry.lpDelta,
      observedBatchDelta: entry.observedBatchDelta,
      ratingDelta: entry.ratingDelta,
      rankBefore: entry.rankBefore,
      rankAfter: entry.rankAfter,
      ratingAfter: entry.ratingAfter,
    };
  });

  const values = chartData.map((d) => d.value);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const pad = Math.max(25, Math.round((maxVal - minVal) * 0.15));

  const netDelta = hasRankTrack ? report.summary.netLpDelta : report.summary.netRatingDelta;
  const peakDisplay = hasRankTrack && report.summary.peakTotalLp !== null
    ? formatShortRank(totalLpToRank(report.summary.peakTotalLp, report.endingRank?.tier || 'MASTER'))
    : `${Math.max(...log.map((e) => e.ratingAfter))} Elo`;

  const displayRows = [...log].reverse();
  const visibleRows = showAllRows ? displayRows : displayRows.slice(0, 8);

  const handleApplySimulation = (e: React.FormEvent) => {
    e.preventDefault();
    const startRank = normalizeRankState({
      tier: simTier,
      division: isApex ? '' : simDivision,
      lp: Number(simLp) || 0,
    });
    if (startRank) {
      onSimulateStartRank(startRank);
    }
  };

  return (
    <div className="mt-5 border-t border-gray-100 pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-[10px] text-gray-500 font-bold uppercase tracking-wider">
            Rank Progression &amp; Match Log ({report.sourceSummary.totalMatches} Ranked Games)
          </p>
          {report.sourceSummary.observedExact > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[9px] font-bold">
              {report.sourceSummary.observedExact} Observed
            </span>
          )}
          {report.sourceSummary.observedBatched > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[9px] font-bold">
              {report.sourceSummary.observedBatched} Batch
            </span>
          )}
          {report.sourceSummary.estimated > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[9px] font-bold">
              {report.sourceSummary.estimated} Est.{report.isLocalFallback ? ' (Local)' : ''}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowSimulator((v) => !v)}
            className="text-[10px] px-2 py-1 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-700 font-bold hover:bg-indigo-100 transition-colors"
          >
            {showSimulator ? 'Hide Simulator' : 'Simulate From Rank'}
          </button>
          <button
            type="button"
            onClick={() => setShowTable((v) => !v)}
            className="text-[10px] px-2 py-1 rounded-md border border-gray-200 bg-gray-50 text-gray-700 font-bold hover:bg-gray-100 transition-colors"
          >
            {showTable ? 'Hide Log' : 'View MatchLog'}
          </button>
        </div>
      </div>

      {/* Optional Starting Rank Simulator */}
      {showSimulator && (
        <form
          onSubmit={handleApplySimulation}
          className="mb-3 p-3 rounded-xl bg-indigo-50/50 border border-indigo-100 flex flex-wrap items-end gap-2"
        >
          <div className="flex flex-col">
            <label className="text-[9px] font-bold text-indigo-800 uppercase mb-1">Start Tier</label>
            <select
              value={simTier}
              onChange={(e) => setSimTier(e.target.value)}
              className="bg-white border border-indigo-200 rounded-lg px-2 py-1 text-xs font-bold text-gray-800"
            >
              {SIM_TIERS.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          </div>
          {!isApex && (
            <div className="flex flex-col">
              <label className="text-[9px] font-bold text-indigo-800 uppercase mb-1">Div</label>
              <select
                value={simDivision}
                onChange={(e) => setSimDivision(e.target.value)}
                className="bg-white border border-indigo-200 rounded-lg px-2 py-1 text-xs font-bold text-gray-800"
              >
                {DIVISION_ORDER.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          )}
          <div className="flex flex-col w-20">
            <label className="text-[9px] font-bold text-indigo-800 uppercase mb-1">LP</label>
            <input
              type="number"
              min={0}
              max={isApex ? 2500 : 99}
              value={simLp}
              onChange={(e) => setSimLp(e.target.value)}
              className="bg-white border border-indigo-200 rounded-lg px-2 py-1 text-xs font-bold text-gray-800"
            />
          </div>
          <button
            type="submit"
            disabled={simulating}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 disabled:opacity-50 transition-colors"
          >
            {simulating ? 'Running…' : 'Simulate'}
          </button>
          <button
            type="button"
            disabled={simulating}
            onClick={() => onSimulateStartRank(null)}
            className="px-2.5 py-1.5 rounded-lg bg-white border border-gray-200 text-gray-600 text-xs font-bold hover:bg-gray-50 transition-colors"
          >
            Reset
          </button>
          <p className="w-full text-[10px] text-indigo-700 mt-1">
            Retroactive LP is simulated via 8-player pairwise Elo (K={report.kFactor || 96}).
            Riot&apos;s API only exposes historical placements, not per-match LP or hidden MMR.
          </p>
        </form>
      )}

      {/* Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3 text-center">
        <div className="bg-gray-50 py-2 px-2 rounded-lg border border-gray-100">
          <p className="text-[9px] text-gray-500 font-bold uppercase">
            Start{report.inferredStart ? ' (Est.)' : ''}
          </p>
          <p className="text-xs font-extrabold text-gray-800 truncate">
            {hasRankTrack ? formatShortRank(report.startingRank) : `${report.startingRating} Elo`}
          </p>
        </div>
        <div className="bg-gray-50 py-2 px-2 rounded-lg border border-gray-100">
          <p className="text-[9px] text-gray-500 font-bold uppercase">End</p>
          <p className="text-xs font-extrabold text-gray-800 truncate">
            {hasRankTrack ? formatShortRank(report.endingRank) : `${report.endingRating} Elo`}
          </p>
        </div>
        <div className="bg-gray-50 py-2 px-2 rounded-lg border border-gray-100">
          <p className="text-[9px] text-gray-500 font-bold uppercase">Net Δ</p>
          <p className={`text-xs font-extrabold ${netDelta !== null && netDelta > 0 ? 'text-emerald-600' : netDelta !== null && netDelta < 0 ? 'text-red-600' : 'text-gray-700'}`}>
            {formatDelta(netDelta, unit)}
          </p>
        </div>
        <div className="bg-gray-50 py-2 px-2 rounded-lg border border-gray-100">
          <p className="text-[9px] text-gray-500 font-bold uppercase">Peak</p>
          <p className="text-xs font-extrabold text-indigo-700 truncate">{peakDisplay}</p>
        </div>
      </div>

      {/* Progression Chart */}
      <div className="h-44 w-full bg-gray-50 rounded-xl border border-gray-100 p-2 sm:p-4">
        <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0}>
          <LineChart data={chartData} margin={{ top: 5, right: 12, left: -12, bottom: 0 }}>
            <XAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: '#9ca3af', fontWeight: 'bold' }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              domain={[Math.max(0, minVal - pad), maxVal + pad]}
              tick={{ fontSize: 10, fill: '#9ca3af', fontWeight: 'bold' }}
              axisLine={false}
              tickLine={false}
              tickFormatter={(val: number) =>
                hasRankTrack ? `${totalLpToRank(val).tier.slice(0, 1)}${totalLpToRank(val).division}` : String(val)
              }
            />
            <Tooltip
              content={({ active, payload }) => {
                if (!active || !payload || payload.length === 0) return null;
                const d = payload[0].payload;
                const isObservedExact = d.source === 'observed' && d.batchSize === 1;
                const isBatch = d.source === 'observed' && d.batchSize > 1;
                return (
                  <div className="bg-white rounded-lg shadow-lg border border-gray-200 p-2.5 text-xs">
                    <div className="flex items-center justify-between gap-3 mb-1">
                      <span className="font-extrabold text-gray-800">
                        Game #{d.index} • #{d.placement}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${isObservedExact ? 'bg-emerald-50 text-emerald-700' : isBatch ? 'bg-amber-50 text-amber-700' : 'bg-indigo-50 text-indigo-700'}`}>
                        {isObservedExact ? 'Observed' : isBatch ? `Batch (${d.batchSize})` : 'Estimated'}
                      </span>
                    </div>
                    <p className="text-[10px] text-gray-500 font-semibold mb-1">{d.matchId} • {d.label}</p>
                    {d.rankAfter && (
                      <p className="font-bold text-gray-700">
                        {formatShortRank(d.rankBefore)} → {formatShortRank(d.rankAfter)}
                      </p>
                    )}
                    <p className={`font-extrabold mt-0.5 ${((hasRankTrack ? (d.lpDelta ?? d.observedBatchDelta) : d.ratingDelta) ?? 0) >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                      {isBatch && d.observedBatchDelta !== null
                        ? `Batch Δ: ${formatDelta(d.observedBatchDelta, 'LP')}`
                        : hasRankTrack
                          ? `Δ: ${formatDelta(d.lpDelta, 'LP')}`
                          : `Δ: ${formatDelta(d.ratingDelta, 'Elo')} (${d.ratingAfter} Elo)`}
                    </p>
                  </div>
                );
              }}
            />
            <Line
              type="monotone"
              dataKey="value"
              stroke="#4f46e5"
              strokeWidth={2.5}
              dot={(props: any) => {
                const { cx, cy, payload } = props;
                if (cx === undefined || cy === undefined) return <g key={`empty-${payload?.index}`} />;
                const fill =
                  payload.source === 'observed'
                    ? payload.batchSize === 1
                      ? '#10b981'
                      : '#f59e0b'
                    : '#6366f1';
                return (
                  <circle
                    key={`dot-${payload.matchId}`}
                    cx={cx}
                    cy={cy}
                    r={payload.source === 'observed' ? 4 : 2.5}
                    fill={fill}
                    stroke="#fff"
                    strokeWidth={1.5}
                  />
                );
              }}
              activeDot={{ r: 5, strokeWidth: 0, fill: '#4f46e5' }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* Expandable MatchLog Table */}
      {showTable && (
        <div className="mt-3 overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="min-w-full text-xs">
            <thead className="bg-gray-50 text-[9px] uppercase text-gray-500 font-bold tracking-wider">
              <tr>
                <th className="py-2 px-2.5 text-left">Date</th>
                <th className="py-2 px-2 text-center">Place</th>
                <th className="py-2 px-2.5 text-left">Start</th>
                <th className="py-2 px-2.5 text-left">End</th>
                <th className="py-2 px-2.5 text-right">Δ</th>
                <th className="py-2 px-2.5 text-right">Elo</th>
                <th className="py-2 px-2.5 text-center">Source</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {visibleRows.map((entry) => {
                const isObservedExact = entry.source === 'observed' && entry.batchSize === 1;
                const isBatch = entry.source === 'observed' && entry.batchSize > 1;
                const deltaValue = isBatch
                  ? entry.observedBatchDelta
                  : hasRankTrack
                    ? entry.lpDelta
                    : entry.ratingDelta;
                return (
                  <tr key={entry.matchId} className="hover:bg-gray-50">
                    <td className="py-1.5 px-2.5 text-gray-600 whitespace-nowrap">
                      {entry.playedAt ? new Date(entry.playedAt).toLocaleDateString() : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-center">
                      <span className={`font-extrabold ${entry.placement === 1 ? 'text-green-600' : entry.placement <= 4 ? 'text-blue-600' : entry.placement === 8 ? 'text-red-600' : 'text-gray-600'}`}>
                        #{entry.placement}
                      </span>
                    </td>
                    <td className="py-1.5 px-2.5 text-gray-600 whitespace-nowrap">
                      {entry.rankBefore ? formatShortRank(entry.rankBefore) : entry.ratingBefore}
                    </td>
                    <td className="py-1.5 px-2.5 font-semibold text-gray-800 whitespace-nowrap">
                      {entry.rankAfter ? formatShortRank(entry.rankAfter) : entry.ratingAfter}
                    </td>
                    <td className={`py-1.5 px-2.5 text-right font-extrabold whitespace-nowrap ${deltaValue !== null && deltaValue > 0 ? 'text-emerald-600' : deltaValue !== null && deltaValue < 0 ? 'text-red-600' : 'text-gray-500'}`}>
                      {isBatch && entry.observedBatchDelta !== null
                        ? `${formatDelta(entry.observedBatchDelta, 'LP')} (${entry.batchSize}g)`
                        : formatDelta(deltaValue, unit)}
                    </td>
                    <td className="py-1.5 px-2.5 text-right text-gray-600 whitespace-nowrap font-mono">
                      {entry.ratingAfter}
                    </td>
                    <td className="py-1.5 px-2.5 text-center whitespace-nowrap">
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${isObservedExact ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : isBatch ? 'bg-amber-50 text-amber-700 border border-amber-200' : 'bg-indigo-50 text-indigo-700 border border-indigo-200'}`}>
                        {isObservedExact ? 'Observed' : isBatch ? 'Batch' : 'Est.'}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {displayRows.length > 8 && (
            <button
              type="button"
              onClick={() => setShowAllRows((v) => !v)}
              className="w-full py-1.5 text-[11px] font-bold text-indigo-600 bg-indigo-50/50 hover:bg-indigo-50 border-t border-gray-100 transition-colors"
            >
              {showAllRows ? 'Show Latest 8' : `Show All ${displayRows.length} Entries`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
