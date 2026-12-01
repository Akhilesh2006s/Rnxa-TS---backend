// Project-wise timesheet report: hours per project, split by status, phase and
// person, with a person-by-period grid. Scoped like every other report.
import type { SessionUser } from "../auth.js";
import { prisma } from "../db.js";
import { addDays, daysBetween, weekStart } from "./dates.js";
import { reportScope } from "./summaries.js";

/** Up to this many days the grid has a column per day; longer periods use weeks. */
const DAILY_LIMIT = 62;

export interface GridColumn {
  key: string; // first day of the column
  from: string;
  to: string;
}

export function gridColumns(from: string, to: string): { unit: "day" | "week"; columns: GridColumn[] } {
  if (daysBetween(from, to) < DAILY_LIMIT) {
    const columns: GridColumn[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) columns.push({ key: d, from: d, to: d });
    return { unit: "day", columns };
  }
  const columns: GridColumn[] = [];
  for (let w = weekStart(from); w <= to; w = addDays(w, 7)) {
    columns.push({ key: w, from: w < from ? from : w, to: addDays(w, 6) > to ? to : addDays(w, 6) });
  }
  return { unit: "week", columns };
}

interface Totals {
  minutes: number;
  verifiedMinutes: number;
  waitingMinutes: number;
  draftMinutes: number;
}

const zero = (): Totals => ({ minutes: 0, verifiedMinutes: 0, waitingMinutes: 0, draftMinutes: 0 });

function add(t: Totals, status: string, minutes: number) {
  t.minutes += minutes;
  if (status === "APPROVED") t.verifiedMinutes += minutes;
  else if (status === "SUBMITTED") t.waitingMinutes += minutes;
  else t.draftMinutes += minutes;
}

/** Rejected time is left out, as in the other reports. */
export async function projectReport(user: SessionUser, from: string, to: string, projectId?: string) {
  const entries = await prisma.timesheetEntry.findMany({
    where: {
      AND: [
        await reportScope(user),
        { workDate: { gte: from, lte: to }, status: { not: "REJECTED" } },
        projectId ? { projectId } : {},
      ],
    },
    select: {
      workDate: true,
      minutes: true,
      status: true,
      user: { select: { id: true, name: true } },
      project: { select: { id: true, code: true, name: true, client: true, startDate: true, endDate: true, active: true } },
      phase: { select: { id: true, name: true, sortOrder: true } },
    },
    orderBy: { workDate: "asc" },
  });

  const grid = gridColumns(from, to);
  const columnOf = (date: string) => (grid.unit === "day" ? date : weekStart(date));

  type Person = Totals & { id: string; name: string; entries: number; cells: Record<string, number> };
  type Phase = Totals & { id: string | null; name: string; sortOrder: number };
  type Project = Totals & {
    id: string;
    code: string;
    name: string;
    client: string | null;
    startDate: string | null;
    endDate: string | null;
    active: boolean;
    entries: number;
    lastActivity: string | null;
    phases: Map<string, Phase>;
    people: Map<string, Person>;
    cells: Record<string, number>;
  };
  const projects = new Map<string, Project>();
  const total = zero();

  for (const e of entries) {
    let p = projects.get(e.project.id);
    if (!p) {
      p = { ...e.project, ...zero(), entries: 0, lastActivity: null, phases: new Map(), people: new Map(), cells: {} };
      projects.set(p.id, p);
    }
    add(p, e.status, e.minutes);
    add(total, e.status, e.minutes);
    p.entries += 1;
    p.lastActivity = e.workDate;

    const phaseKey = e.phase?.id ?? "none";
    let ph = p.phases.get(phaseKey);
    if (!ph) {
      ph = { id: e.phase?.id ?? null, name: e.phase?.name ?? "No phase", sortOrder: e.phase?.sortOrder ?? 9999, ...zero() };
      p.phases.set(phaseKey, ph);
    }
    add(ph, e.status, e.minutes);

    let person = p.people.get(e.user.id);
    if (!person) {
      person = { ...e.user, ...zero(), entries: 0, cells: {} };
      p.people.set(person.id, person);
    }
    add(person, e.status, e.minutes);
    person.entries += 1;
    const col = columnOf(e.workDate);
    person.cells[col] = (person.cells[col] ?? 0) + e.minutes;
    p.cells[col] = (p.cells[col] ?? 0) + e.minutes;
  }

  return {
    from,
    to,
    unit: grid.unit,
    columns: grid.columns,
    total,
    entryCount: entries.length,
    peopleCount: new Set(entries.map((e) => e.user.id)).size,
    projects: [...projects.values()]
      .sort((a, b) => b.minutes - a.minutes)
      .map(({ phases, people, ...p }) => ({
        ...p,
        phases: [...phases.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
        people: [...people.values()].sort((a, b) => b.minutes - a.minutes),
      })),
  };
}

export type ProjectReport = Awaited<ReturnType<typeof projectReport>>;
