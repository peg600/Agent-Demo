"""A cloned workflow database never owns another database's external writes."""


def lot_targets(database):
    if database not in {
        "gard_python_" + label
        for label in (
            "api",
            "qa",
            "forms",
            "dispatch",
            "integration",
            "rehearsal",
            "ingestion",
            "daily",
        )
    }:
        raise ValueError("No isolated lot target")
    # Preserve the first staging area's existing data and read alias.
    prefix = "gard_python" if database == "gard_python_ingestion" else database
    return prefix + "_lots_stage_v1", prefix + "_lots_read"
