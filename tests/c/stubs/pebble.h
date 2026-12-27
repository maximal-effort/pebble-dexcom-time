#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#ifndef GRect
typedef struct GPoint {
  int16_t x;
  int16_t y;
} GPoint;

typedef struct GSize {
  int16_t w;
  int16_t h;
} GSize;

typedef struct GRect {
  GPoint origin;
  GSize size;
} GRect;

#define GPoint(x, y) ((GPoint){ (int16_t)(x), (int16_t)(y) })
#define GSize(w, h) ((GSize){ (int16_t)(w), (int16_t)(h) })
#define GRect(x, y, w, h) ((GRect){ { (int16_t)(x), (int16_t)(y) }, { (int16_t)(w), (int16_t)(h) } })
#endif
