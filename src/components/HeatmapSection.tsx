import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { fmtDay, level, MONTHS, parseYmd, ymd } from "../lib/format";

export function HeatmapSection({
  counts,
  selectedDay,
  diaryScope,
  rangeStart,
  rangeEnd,
  todayYmd,
  totalSessions,
  totalCommits,
  repoCount,
  onSelectDay,
}: {
  counts: Record<string, number>;
  selectedDay: string;
  diaryScope: "day" | "week";
  rangeStart: string;
  rangeEnd: string;
  todayYmd: string;
  totalSessions: number;
  totalCommits: number;
  repoCount: number;
  onSelectDay: (d: string) => void;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<{ ds: string; n: number } | null>(null);
  const today = new Date();

  const start = new Date(today);
  start.setDate(start.getDate() - 52 * 7);
  start.setDate(start.getDate() - start.getDay());

  const weeks: { ds: string; n: number; future: boolean }[][] = [];
  const cur = new Date(start);

  for (let w = 0; w < 53; w++) {
    const days = [];
    for (let dow = 0; dow < 7; dow++) {
      const ds = ymd(cur);
      days.push({ ds, n: counts[ds] || 0, future: ds > todayYmd });
      cur.setDate(cur.getDate() + 1);
    }
    weeks.push(days);
  }

  let prevM = -1;
  const rawMonthLabels = weeks.map((days) => {
    const dt = parseYmd(days[0].ds);
    const m = dt.getMonth();
    if (m !== prevM) {
      const isNewYear = prevM !== -1 && m === 0;
      prevM = m;
      return isNewYear ? `${MONTHS[m]} '${String(dt.getFullYear()).slice(-2)}` : MONTHS[m];
    }
    return "";
  });
  // Avoid colliding month labels when the first week is right before a month boundary
  const monthLabels = rawMonthLabels.map((lbl, i) => {
    if (i === 0 && (rawMonthLabels[1] || rawMonthLabels[2])) return "";
    return lbl;
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = scrollRef.current.scrollWidth;
    }
  }, []);

  return (
    <section class="px-heatmap-strip">
      <div class="px-heatmap-top">
        <div class="px-heatmap-title-row">
          <strong>52-Week Activity</strong>
          {hovered ? (
            <span class="px-heat-hover-pill">
              {fmtDay(hovered.ds)} · {hovered.n} item{hovered.n === 1 ? "" : "s"}
            </span>
          ) : (
            <span>
              · {totalSessions} sessions + {totalCommits} commits across{" "}
              {repoCount} repos
            </span>
          )}
        </div>

        <div class="px-heat-legend" title="Daily intensity">
          <span>Less</span>
          <i class="px-heat-cell" style={{ cursor: "default" }} />
          <i class="px-heat-cell l1" style={{ cursor: "default" }} />
          <i class="px-heat-cell l2" style={{ cursor: "default" }} />
          <i class="px-heat-cell l3" style={{ cursor: "default" }} />
          <i class="px-heat-cell l4" style={{ cursor: "default" }} />
          <span>More</span>
        </div>
      </div>

      <div
        class="px-heat-scroll"
        ref={scrollRef}
        onMouseLeave={() => setHovered(null)}
      >
        <div class="px-heat-inner">
          <div class="px-heat-months">
            {monthLabels.map((lbl, i) => (
              <span key={i} class="px-heat-month-lbl">
                {lbl}
              </span>
            ))}
          </div>

          <div class="px-heat-body">
            <div class="px-heat-dow">
              <span />
              <span>Mon</span>
              <span />
              <span>Wed</span>
              <span />
              <span>Fri</span>
              <span />
            </div>

            <div class="px-heat-grid">
              {weeks.map((days, wIdx) => (
                <div key={wIdx} class="px-heat-col">
                  {days.map((d) => {
                    const lv = level(d.n);
                    const isSel =
                      diaryScope === "day" && d.ds === selectedDay;
                    const isInRange =
                      diaryScope === "week" &&
                      d.ds >= rangeStart &&
                      d.ds <= rangeEnd;
                    const isToday = d.ds === todayYmd;
                    return (
                      <button
                        key={d.ds}
                        disabled={d.future}
                        class={`px-heat-cell ${lv ? `l${lv}` : ""} ${
                          isSel ? "sel" : ""
                        } ${isInRange ? "in-range" : ""} ${
                          isToday ? "today" : ""
                        } ${d.future ? "future" : ""}`}
                        aria-label={`${fmtDay(d.ds)} — ${d.n} item(s)`}
                        onMouseEnter={() =>
                          !d.future && setHovered({ ds: d.ds, n: d.n })
                        }
                        onClick={() => onSelectDay(d.ds)}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

