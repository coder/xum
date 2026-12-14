/*
 * APFS private-size probe for Xum workspace storage accounting.
 *
 * Reads length-prefixed file paths from stdin (one "<byteLength>\n<path>" pair per file) and
 * writes one JSON object per line to stdout:
 *   {"path":"...","privateSize":N,"cloneId":N,"cloneRefcnt":N}
 *   {"path":"...","error":"..."}
 * privateSize is ATTR_CMNEXT_PRIVATESIZE: the bytes of the file's data that are NOT shared
 * through APFS clone/hard-link co-w sharing. A non-zero exit means the whole batch failed.
 * Never follows symlinks (FSOPT_NOFOLLOW), never modifies anything: read-only getattrlist.
 */
#include <sys/attr.h>
#include <sys/errno.h>
#include <sys/xattr.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>

#define MAX_PATH 4096

static void emit_error(const char *path, const char *message) {
  // Minimal JSON escaping for the characters a path can contain.
  fputs("{\"path\":", stdout);
  putchar('"');
  for (const char *p = path; *p; p++) {
    switch (*p) {
      case '"': fputs("\\\"", stdout); break;
      case '\\': fputs("\\\\", stdout); break;
      case '\n': fputs("\\n", stdout); break;
      case '\r': fputs("\\r", stdout); break;
      case '\t': fputs("\\t", stdout); break;
      default:
        if ((unsigned char)*p < 0x20) {
          printf("\\u%04x", (unsigned char)*p);
        } else {
          putchar(*p);
        }
    }
  }
  printf("\",\"error\":\"%s\"}\n", message);
}

static void emit_ok(const char *path, uint64_t privateSize, uint64_t cloneId,
                    uint32_t cloneRefcnt) {
  printf("{\"path\":\"");
  for (const char *p = path; *p; p++) {
    switch (*p) {
      case '"': fputs("\\\"", stdout); break;
      case '\\': fputs("\\\\", stdout); break;
      case '\n': fputs("\\n", stdout); break;
      case '\r': fputs("\\r", stdout); break;
      case '\t': fputs("\\t", stdout); break;
      default:
        if ((unsigned char)*p < 0x20) {
          printf("\\u%04x", (unsigned char)*p);
        } else {
          putchar(*p);
        }
    }
  }
  printf("\",\"privateSize\":%llu,\"cloneId\":%llu,\"cloneRefcnt\":%u}\n",
         (unsigned long long)privateSize, (unsigned long long)cloneId, cloneRefcnt);
}

/*
 * Response layout for FSOPT_ATTR_CMN_EXTENDED, derived empirically on macOS 26
 * (fixture with cp -c clones, a diverged clone and hard links, 2026-12-14):
 *   [0..3]   total response length
 *   [4..7]   returned common-attribute bitmap
 *   [8..19]  reserved (zeros when no common values are requested)
 *   [20..23] returned fork-attribute bitmap
 *   [24..31] ATTR_CMNEXT_PRIVATESIZE value
 *   [32..39] ATTR_CMNEXT_CLONEID value
 *   [40..43] ATTR_CMNEXT_CLONE_REFCNT value
 * Fork attributes are requested in forkattr (not commonattr): the NEXT bits in
 * commonattr return a different bitmap and no values.
 */
#define RESPONSE_FORK_BITMAP_OFFSET 20
#define RESPONSE_VALUES_OFFSET 24

static int probe_path(const char *path, uint64_t *privateSize, uint64_t *cloneId,
                      uint32_t *cloneRefcnt, char *errorMessage, size_t errorMessageSize) {
  struct attrlist attrs;
  memset(&attrs, 0, sizeof(attrs));
  attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
  attrs.commonattr = ATTR_CMN_RETURNED_ATTRS;
  attrs.forkattr = ATTR_CMNEXT_PRIVATESIZE | ATTR_CMNEXT_CLONEID | ATTR_CMNEXT_CLONE_REFCNT;

  unsigned char buffer[128];
  memset(buffer, 0, sizeof(buffer));

  int rc = getattrlist(path, &attrs, buffer, sizeof(buffer),
                       FSOPT_ATTR_CMN_EXTENDED | FSOPT_NOFOLLOW);
  if (rc != 0) {
    snprintf(errorMessage, errorMessageSize, "getattrlist failed: %s", strerror(errno));
    return -1;
  }

  uint32_t length = 0;
  memcpy(&length, buffer, sizeof(length));
  if (length < RESPONSE_VALUES_OFFSET + 8 + 8 + 4 || length > sizeof(buffer)) {
    snprintf(errorMessage, errorMessageSize, "getattrlist returned a short buffer (len=%u fork=0x%x)", length, *(unsigned int*)(buffer+20));
    return -1;
  }

  attrgroup_t returnedFork = 0;
  memcpy(&returnedFork, buffer + RESPONSE_FORK_BITMAP_OFFSET, sizeof(returnedFork));
  if (!(returnedFork & ATTR_CMNEXT_PRIVATESIZE)) {
    snprintf(errorMessage, errorMessageSize, "volume does not report private size");
    return -1;
  }

  memcpy(privateSize, buffer + RESPONSE_VALUES_OFFSET, sizeof(*privateSize));
  memcpy(cloneId, buffer + RESPONSE_VALUES_OFFSET + 8, sizeof(*cloneId));
  memcpy(cloneRefcnt, buffer + RESPONSE_VALUES_OFFSET + 16, sizeof(*cloneRefcnt));
  return 0;
}

int main(void) {
  char lengthLine[32];
  char path[MAX_PATH];

  while (fgets(lengthLine, sizeof(lengthLine), stdin) != NULL) {
    unsigned long length = strtoul(lengthLine, NULL, 10);
    if (length == 0 || length >= MAX_PATH) {
      emit_error("", "invalid path length");
      continue;
    }
    size_t read = fread(path, 1, length, stdin);
    path[read] = '\0';
    if (read < length) {
      emit_error(path, "truncated path input");
      break;
    }
    // Consume the path's trailing newline.
    int newline = fgetc(stdin);
    if (newline != '\n' && newline != EOF) {
      emit_error(path, "malformed path input");
      break;
    }

    uint64_t privateSize = 0;
    uint64_t cloneId = 0;
    uint32_t cloneRefcnt = 0;
    char errorMessage[128];
    if (probe_path(path, &privateSize, &cloneId, &cloneRefcnt, errorMessage,
                   sizeof(errorMessage)) != 0) {
      emit_error(path, errorMessage);
    } else {
      emit_ok(path, privateSize, cloneId, cloneRefcnt);
    }
    fflush(stdout);
  }
  return 0;
}
