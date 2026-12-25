---
name: validation-library
description: 境界の検証には zod 4 を使う
applies-to: "*"
type: library-preference
alwaysApply: false
paths:
  - "src/**/*.ts"
  - "test/**/*.ts"
---

# 境界の検証

`validation-libraries/zod.md`を使う。importは`import { z } from "zod";`にそろえる。

繰り返し使うschemaは`compileWhenHot`で包む。書き方は周囲のschemaに合わせる。
