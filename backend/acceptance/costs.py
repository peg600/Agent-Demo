"""Aggregate finished Python-only jobs. No source text, identifiers or action inputs."""

import json

from bench import ROOT, run

SQL = """
WITH records AS (
  SELECT f.input->>'kind' AS kind, i.job_id, i.status, i.attempts, i.id,
     min(a.started_at) AS first, max(a.finished_at) AS last,
     count(*) FILTER(WHERE a.kind='model') AS models,
     count(*) FILTER(WHERE a.kind='tool') AS tools,
     sum(coalesce(a.input_tokens,0)+coalesce(a.output_tokens,0)) AS tokens,
     (array_agg(a.artifact->'value'->'reports' ORDER BY a.sequence DESC)
       FILTER(WHERE a.operation='completion_report'))[1] AS reports
  FROM app.ingestion_jobs j JOIN app.ingestion_items i ON i.job_id=j.id
  JOIN app.ingestion_files f ON f.item_id=i.id
  LEFT JOIN app.ingestion_actions a ON a.item_id=i.id
  WHERE j.strategy='python-v1' AND f.input->>'kind' IN ('document','lot')
    AND i.status IN ('failed','staged','needs_review')
  GROUP BY 1,2,3,4,5
), windows AS (
  SELECT kind,job_id,extract(epoch from max(last)-min(first)) AS span
  FROM records GROUP BY 1,2
), grouped AS (
  SELECT kind,count(*) AS items,count(DISTINCT job_id) AS jobs,
    count(*) FILTER(WHERE status='failed') AS failed,
    count(*) FILTER(WHERE status='needs_review') AS manual,
    count(*) FILTER(WHERE attempts>1) AS retried,
    sum(models) AS models,sum(tools) AS tools,sum(tokens) AS tokens,
    count(*) FILTER(WHERE jsonb_array_length(reports)>1 AND reports->0->>'setHash'=reports->-1->>'setHash') AS retested,
    count(*) FILTER(WHERE jsonb_array_length(reports)>1 AND reports->0->>'setHash'=reports->-1->>'setHash'
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(reports->0->'items') WITH ORDINALITY AS x(item,idx)
        WHERE (item->>'passed')::boolean AND NOT coalesce((reports->-1->'items'->(idx::int-1)->>'passed')::boolean,false)
      )
      AND (reports->-1->'human'->>'passed')::int >= (reports->0->'human'->>'passed')::int
      AND (reports->-1->'human'->>'passed')::int+(reports->-1->'generated'->>'passed')::int >
          (reports->0->'human'->>'passed')::int+(reports->0->'generated'->>'passed')::int) AS improved,
    count(*) FILTER(WHERE jsonb_array_length(reports)>1 AND reports->0->>'setHash'=reports->-1->>'setHash'
      AND status='staged') AS recovered
  FROM records GROUP BY 1
)
SELECT row_to_json(g) FROM (
SELECT grouped.*, w.seconds FROM grouped JOIN (SELECT kind,sum(span) AS seconds FROM windows GROUP BY 1) w USING(kind)
) g ORDER BY g.kind
"""


def summarize(db):
    lines = run(
        "docker",
        "exec",
        "gard-python-postgres-1",
        "psql",
        "-XAt",
        "-U",
        "gard_python_owner",
        "-d",
        "gard_python_" + db,
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        SQL,
    )
    results = {}
    for line in lines.splitlines():
        r = json.loads(line)
        for key in ("tokens", "tools", "models", "manual", "retried", "failed"):
            r[key + "PerItem"] = round(r[key] / r["items"], 4)
        r.update(
            perMinute=round(60 * r["items"] / r["seconds"], 3) if r["seconds"] else None,
            improvementRate=r["improved"] / r["retested"] if r["retested"] else None,
            moneyPerItem=None,
        )
        results[r.pop("kind")] = r
    return results


if __name__ == "__main__":
    results = {k: summarize(k) for k in ("ingestion", "integration")}
    (ROOT / ".local/report-costs.json").write_text(json.dumps(results, indent=2) + "\n", "utf-8")
    print(results)
