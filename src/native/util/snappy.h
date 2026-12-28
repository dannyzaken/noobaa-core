/* Copyright (C) 2016 NooBaa */
#pragma once

#include "struct_buf.h"

namespace noobaa
{

int nb_snappy_compress(struct NB_Bufs* bufs, struct NB_Bufs* errors);
int nb_snappy_uncompress(struct NB_Bufs* bufs, struct NB_Bufs* errors);
// PERF PROTOTYPE (RHSTOR-9608): uncompress into a buffer that the caller owns, without a malloc.
// The length in the snappy header must be equal to expected_len, and it is checked before any
// write to `out`. Returns 0 on success. On failure returns -1 and adds a message to `errors`,
// and `out` may have partial data. `compressed` is not changed or freed in either case.
int nb_snappy_uncompress_into(
    struct NB_Bufs* compressed,
    uint8_t* out,
    int out_capacity,
    int expected_len,
    struct NB_Bufs* errors);
}
