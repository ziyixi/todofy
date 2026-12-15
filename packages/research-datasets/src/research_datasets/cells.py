"""Plain cell values of a column for per-value Python code.

pandas 3 stores text in a ``str`` column whose missing value is NaN, a float that is truthy and not a ``str``;
pandas 2 kept the same data as objects holding None. Code that walks cells (``if value``,
``isinstance(value, str)``, ``value is None``) reads them through :func:`object_cells`, which gives a missing text
cell as None again. Other dtypes are unchanged.
"""

from __future__ import annotations

import numpy as np
import pandas as pd


def _text(dtype: object) -> bool:
    return isinstance(dtype, pd.StringDtype)


def object_cells(values: pd.Series | pd.Index | pd.DataFrame) -> np.ndarray:
    """``values.to_numpy(dtype=object)`` with a missing text cell as None."""
    if isinstance(values, pd.DataFrame):
        text = [position for position, dtype in enumerate(values.dtypes) if _text(dtype)]
        result = values.to_numpy(dtype=object)
        for position in text:
            column = result[:, position]
            column[pd.isna(column)] = None
        return result
    if _text(values.dtype):
        return values.to_numpy(dtype=object, na_value=None)
    return values.to_numpy(dtype=object)
