# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.
"""Regenerates the binary/archive E2E fixtures from dataset.csv so every format carries the same 10 rows.

Usage (from this directory): pip install pyarrow fastavro tzdata && python generate_format_datasets.py
Outputs: dataset.tsv, dataset.parquet, dataset.avro, dataset.orc, dataset.csv.zip, dataset_folder.csv.zip
Column names match the E2E table schema, so the files can be ingested without a mapping.
"""

import csv
import io
import os
import zipfile
from datetime import datetime, timezone

import fastavro
import pyarrow as pa
import pyarrow.orc as orc
import pyarrow.parquet as pq

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(HERE, "dataset.csv")
# Fixed timestamp so regenerated archives are byte-for-byte stable.
ZIP_DATE = (2024, 1, 1, 0, 0, 0)

COLUMNS = [
    "rownumber", "rowguid", "xdouble", "xfloat", "xbool", "xint16", "xint32", "xint64", "xuint8", "xuint16",
    "xuint32", "xuint64", "xdate", "xsmalltext", "xtext", "xnumberAsText", "xtime", "xtextWithNulls", "xdynamicWithNulls",
]


def read_rows():
    with open(SOURCE, newline="", encoding="utf-8") as f:
        rows = list(csv.reader(f))
    assert all(len(r) == len(COLUMNS) for r in rows), "dataset.csv must have one value per table column"
    return rows


def typed_columns(rows):
    def col(name):
        return [r[COLUMNS.index(name)] for r in rows]

    def parse_date(value):
        # dataset.csv uses 7 fractional digits; Python supports 6 and all values here are whole seconds.
        return datetime.strptime(value[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)

    return {
        "rownumber": [int(v) for v in col("rownumber")],
        "rowguid": col("rowguid"),
        "xdouble": [float(v) for v in col("xdouble")],
        "xfloat": [float(v) for v in col("xfloat")],
        "xbool": [v == "1" for v in col("xbool")],
        "xint16": [int(v) for v in col("xint16")],
        "xint32": [int(v) for v in col("xint32")],
        "xint64": [int(v) for v in col("xint64")],
        "xuint8": [int(v) for v in col("xuint8")],
        "xuint16": [int(v) for v in col("xuint16")],
        "xuint32": [int(v) for v in col("xuint32")],
        "xuint64": [int(v) for v in col("xuint64")],
        "xdate": [parse_date(v) for v in col("xdate")],
        "xsmalltext": col("xsmalltext"),
        "xtext": col("xtext"),
        "xnumberAsText": col("xnumberAsText"),
        "xtime": col("xtime"),
        "xtextWithNulls": [v or None for v in col("xtextWithNulls")],
        "xdynamicWithNulls": [v or None for v in col("xdynamicWithNulls")],
    }


def arrow_table(data):
    schema = pa.schema(
        [
            ("rownumber", pa.int32()),
            ("rowguid", pa.string()),
            ("xdouble", pa.float64()),
            ("xfloat", pa.float64()),
            ("xbool", pa.bool_()),
            ("xint16", pa.int16()),
            ("xint32", pa.int32()),
            ("xint64", pa.int64()),
            ("xuint8", pa.int64()),
            ("xuint16", pa.int64()),
            ("xuint32", pa.int64()),
            ("xuint64", pa.int64()),
            ("xdate", pa.timestamp("us", tz="UTC")),
            ("xsmalltext", pa.string()),
            ("xtext", pa.string()),
            ("xnumberAsText", pa.string()),
            ("xtime", pa.string()),
            ("xtextWithNulls", pa.string()),
            ("xdynamicWithNulls", pa.string()),
        ]
    )
    return pa.table({name: data[name] for name in COLUMNS}, schema=schema)


def write_avro(data, path):
    nullable_string = ["null", "string"]
    schema = fastavro.parse_schema(
        {
            "type": "record",
            "name": "Dataset",
            "fields": [
                {"name": "rownumber", "type": "int"},
                {"name": "rowguid", "type": "string"},
                {"name": "xdouble", "type": "double"},
                {"name": "xfloat", "type": "double"},
                {"name": "xbool", "type": "boolean"},
                {"name": "xint16", "type": "int"},
                {"name": "xint32", "type": "int"},
                {"name": "xint64", "type": "long"},
                {"name": "xuint8", "type": "long"},
                {"name": "xuint16", "type": "long"},
                {"name": "xuint32", "type": "long"},
                {"name": "xuint64", "type": "long"},
                # Legacy "avro" format ignores logical types, so keep the datetime as an ISO-8601 string.
                {"name": "xdate", "type": "string"},
                {"name": "xsmalltext", "type": "string"},
                {"name": "xtext", "type": "string"},
                {"name": "xnumberAsText", "type": "string"},
                {"name": "xtime", "type": "string"},
                {"name": "xtextWithNulls", "type": nullable_string},
                {"name": "xdynamicWithNulls", "type": nullable_string},
            ],
        }
    )
    records = []
    for i in range(len(data["rownumber"])):
        record = {name: data[name][i] for name in COLUMNS}
        record["xdate"] = record["xdate"].strftime("%Y-%m-%dT%H:%M:%SZ")
        records.append(record)
    with open(path, "wb") as f:
        fastavro.writer(f, schema, records, sync_marker=b"node-e2e-fixture")


def write_zip(path, members):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, content in members:
            info = zipfile.ZipInfo(name, date_time=ZIP_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, content)


def ensure_tz_database():
    # The ORC writer needs an IANA tz database; Windows has none, so fall back to the tzdata package.
    if "TZDIR" not in os.environ:
        try:
            import tzdata

            os.environ["TZDIR"] = os.path.join(os.path.dirname(tzdata.__file__), "zoneinfo")
        except ImportError:
            pass


def main():
    ensure_tz_database()
    rows = read_rows()
    data = typed_columns(rows)

    tsv = io.StringIO()
    csv.writer(tsv, delimiter="\t", lineterminator="\n").writerows(rows)
    with open(os.path.join(HERE, "dataset.tsv"), "w", newline="", encoding="utf-8") as f:
        f.write(tsv.getvalue())

    table = arrow_table(data)
    pq.write_table(table, os.path.join(HERE, "dataset.parquet"))
    orc.write_table(table, os.path.join(HERE, "dataset.orc"))
    write_avro(data, os.path.join(HERE, "dataset.avro"))

    with open(SOURCE, "rb") as f:
        csv_bytes = f.read()
    write_zip(os.path.join(HERE, "dataset.csv.zip"), [("dataset.csv", csv_bytes)])
    write_zip(os.path.join(HERE, "dataset_folder.csv.zip"), [("folder/dataset_1.csv", csv_bytes), ("folder/dataset_2.csv", csv_bytes)])


if __name__ == "__main__":
    main()
