/* Copyright (C) 2016 NooBaa */
#pragma once

#include "struct_buf.h"

namespace noobaa
{

int nb_snappy_compress(struct NB_Bufs* bufs, struct NB_Bufs* errors);
int nb_snappy_uncompress(struct NB_Bufs* bufs, struct NB_Bufs* errors);
// PERF TEST ONLY (#3): validate snappy length then RawUncompress into caller buffer (no alloc).
// Returns 0 on success. On failure leaves *bufs unchanged and pushes an error string.
int nb_snappy_uncompress_into(
    struct NB_Bufs* compressed,
    uint8_t* out,
    int out_capacity,
    int expected_len,
    struct NB_Bufs* errors);
}
