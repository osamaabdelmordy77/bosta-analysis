import { BaseFunction, ErrorType, ErrorValueObject, type IFunctionNames } from '@univerjs/engine-formula';
import type { Ctor } from '@univerjs/core';

// IMAGE can transmit cell values in its URL during automatic recalculation.
// Replace its executor before a workbook exists, while retaining the formula.
class LocalOnlyImage extends BaseFunction {
  minParams = 0;
  maxParams = 255;
  calculate() { return ErrorValueObject.create(ErrorType.NA); }
}

export const LOCAL_EXCEL_FORMULA_OVERRIDES: Array<[Ctor<BaseFunction>, IFunctionNames]> = [[LocalOnlyImage, 'IMAGE']];
