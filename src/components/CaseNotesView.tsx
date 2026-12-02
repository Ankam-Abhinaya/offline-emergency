import React, { useMemo, useState } from 'react';
import { FileText, Search, Send } from 'lucide-react';
import type { CaseNoteRecord, SosAlertRecord } from '../types/sos';
import { formatTimestamp } from '../utils/geo';

interface CaseNotesViewProps {
  alerts: SosAlertRecord[];
  caseNotes: CaseNoteRecord[];
  onAddNote: (sosId: string, content: string) => Promise<void>;
  onSelectCase: (sosId: string) => void;
}

export const CaseNotesView: React.FC<CaseNotesViewProps> = ({
  alerts,
  caseNotes,
  onAddNote,
  onSelectCase,
}) => {
  const [selectedCaseId, setSelectedCaseId] = useState<string>(
    alerts[0]?.sosId || ''
  );
  const [noteContent, setNoteContent] = useState('');
  const [search, setSearch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveCaseId =
    selectedCaseId && alerts.some((a) => a.sosId === selectedCaseId)
      ? selectedCaseId
      : alerts[0]?.sosId || '';

  const alertById = useMemo(() => {
    const map = new Map<string, SosAlertRecord>();
    for (const a of alerts) map.set(a.sosId, a);
    return map;
  }, [alerts]);

  const filteredNotes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return caseNotes.filter((n) => {
      if (!q) return true;
      const related = alertById.get(n.sosId);
      return (
        n.content.toLowerCase().includes(q) ||
        n.authorName.toLowerCase().includes(q) ||
        n.sosId.toLowerCase().includes(q) ||
        (related?.senderName || '').toLowerCase().includes(q)
      );
    });
  }, [caseNotes, search, alertById]);

  const conflictLogs = useMemo(
    () => alerts.filter((a) => Boolean(a.conflictResolutionNote)),
    [alerts]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveCaseId || !noteContent.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onAddNote(effectiveCaseId, noteContent.trim());
      setNoteContent('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save note.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Add Field Note Form */}
      <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div>
          <h2 className="text-base font-bold text-slate-900">
            Log Dispatch & Field Note
          </h2>
          <p className="text-xs text-slate-500">
            Attach persistent responder notes to any SOS case. Notes are saved locally in IndexedDB.
          </p>
        </div>

        {alerts.length === 0 ? (
          <div className="border border-slate-200 rounded-lg p-5 text-xs text-slate-500">
            No SOS cases recorded yet. Dispatch or receive an SOS case to log field notes.
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <label
                htmlFor="note-case-select"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Emergency Case
              </label>
              <select
                id="note-case-select"
                value={effectiveCaseId}
                onChange={(e) => setSelectedCaseId(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900"
              >
                {alerts.map((a) => (
                  <option key={a.sosId} value={a.sosId}>
                    {a.senderName} · {a.emergencyType || 'SOS'} ({a.status}) — {a.sosId.slice(0, 14)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="note-body"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Field Update
              </label>
              <textarea
                id="note-body"
                rows={4}
                maxLength={1000}
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
                placeholder="Record triage details, road access constraints, medical status, or relay updates..."
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900"
              />
            </div>

            {error && <p className="text-xs text-red-700">{error}</p>}

            <button
              type="submit"
              disabled={submitting || !noteContent.trim() || !effectiveCaseId}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors"
            >
              <Send className="w-3.5 h-3.5" />
              {submitting ? 'Saving Note...' : 'Save Case Note'}
            </button>
          </form>
        )}

        {conflictLogs.length > 0 && (
          <div className="pt-4 border-t border-slate-200 space-y-2">
            <h3 className="text-xs font-semibold text-slate-700">
              Sync & Conflict Audit Notes ({conflictLogs.length})
            </h3>
            <div className="space-y-2">
              {conflictLogs.map((a) => (
                <div
                  key={a.sosId}
                  className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs space-y-1"
                >
                  <div className="font-mono text-[11px] text-slate-500">
                    {a.sosId} · {a.senderName}
                  </div>
                  <p className="text-slate-700">{a.conflictResolutionNote}</p>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Chronological Notes Feed */}
      <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Recorded Case Notes ({filteredNotes.length})
            </h2>
            <p className="text-xs text-slate-500">
              Timestamped responder notes linked to emergency cases.
            </p>
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter notes or SOS ID..."
              className="w-full pl-9 pr-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900"
            />
          </div>
        </div>

        {filteredNotes.length === 0 ? (
          <div className="border border-slate-200 rounded-lg p-8 text-center space-y-1.5">
            <FileText className="w-7 h-7 text-slate-300 mx-auto" />
            <p className="text-sm font-medium text-slate-800">
              No case notes recorded yet
            </p>
            <p className="text-xs text-slate-500">
              Add a note from the panel on the left or inside any Case Details view.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
            {filteredNotes.map((note) => {
              const linkedAlert = alertById.get(note.sosId);
              return (
                <article key={note.noteId} className="p-4 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-slate-900">
                        {note.authorName}
                      </span>
                      <span aria-hidden="true" className="text-slate-300">
                        ·
                      </span>
                      <span className="font-mono text-slate-500">
                        {note.sosId}
                      </span>
                    </div>
                    <span className="font-mono tabular-nums text-slate-500">
                      {formatTimestamp(note.createdAtMs)}
                    </span>
                  </div>

                  <p className="text-sm text-slate-800 leading-relaxed">
                    {note.content}
                  </p>

                  {linkedAlert && (
                    <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-slate-500">
                      <span>
                        Case: {linkedAlert.senderName} ({linkedAlert.emergencyType || 'Emergency'})
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectCase(linkedAlert.sosId)}
                        className="font-semibold text-slate-800 hover:underline"
                      >
                        Open Case
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
