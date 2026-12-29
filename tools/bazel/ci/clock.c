/*
 * Another time for a test and for every process it starts: loaded with LD_PRELOAD by clocks.py (rule TEST-CLOCK).
 *
 * CLOCK_TIME=23:58 (UTC) in the environment moves the wall clock as if the test had started then, 23:58+45d as if 45
 * days after that; the grammar is that of SERVICE_TEST_TIME (tools/service-kit/testing/src/time-of-day.ts). The first
 * process works out by how many seconds and hands them on, so that all processes of one test have the same clock.
 *
 * The monotonic clock, and with it every timer and sleep, stays as it is. A deadline on the wall clock that a program
 * gives to the C library is moved back, or a lock would wait for weeks. A program that asks the kernel itself (Go) and
 * the times of files keep the real clock.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <semaphore.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/time.h>
#include <time.h>

#define DAY 86400L
#define REAL(result, name, ...)                                                                                        \
  static result (*real)(__VA_ARGS__);                                                                                  \
  if (!real) real = (result(*)(__VA_ARGS__))dlsym(RTLD_NEXT, #name)

static long ahead;

static int real_clock(clockid_t clock, struct timespec *now) {
  REAL(int, clock_gettime, clockid_t, struct timespec *);
  return real(clock, now);
}

__attribute__((constructor)) static void move(void) {
  const char *known = getenv("CLOCK_AHEAD"), *asked = getenv("CLOCK_TIME");
  int hours, minutes, days = 0;
  struct timespec now;
  char seconds[24];
  if (known) {
    ahead = atol(known);
    return;
  }
  if (!asked || sscanf(asked, "%2d:%2d+%3dd", &hours, &minutes, &days) < 2 || real_clock(CLOCK_REALTIME, &now)) return;
  ahead = ((hours * 60L + minutes) * 60 - now.tv_sec % DAY + DAY) % DAY + days * DAY;
  snprintf(seconds, sizeof seconds, "%ld", ahead);
  setenv("CLOCK_AHEAD", seconds, 1);
}

int clock_gettime(clockid_t clock, struct timespec *now) {
  int result = real_clock(clock, now);
  if (!result && (clock == CLOCK_REALTIME || clock == CLOCK_REALTIME_COARSE)) now->tv_sec += ahead;
  return result;
}

int gettimeofday(struct timeval *restrict now, void *restrict zone) {
  REAL(int, gettimeofday, struct timeval *, void *);
  int result = real(now, zone);
  if (!result) now->tv_sec += ahead;
  return result;
}

time_t time(time_t *out) {
  struct timespec now;
  clock_gettime(CLOCK_REALTIME_COARSE, &now);
  if (out) *out = now.tv_sec;
  return now.tv_sec;
}

int timespec_get(struct timespec *now, int base) {
  return base == TIME_UTC && !clock_gettime(CLOCK_REALTIME, now) ? base : 0;
}

/* A deadline between 2001 and 5138 is one on the wall clock: the monotonic clock starts with the machine. */
static struct timespec back(const struct timespec *deadline) {
  struct timespec moved = *deadline;
  if (moved.tv_sec > 1000000000L && moved.tv_sec < 100000000000L) moved.tv_sec -= ahead;
  return moved;
}

int pthread_cond_timedwait(pthread_cond_t *restrict condition, pthread_mutex_t *restrict mutex,
                           const struct timespec *restrict deadline) {
  /* Without its version, dlsym finds the function of 1997, whose condition is another structure. */
  static int (*real)(pthread_cond_t *, pthread_mutex_t *, const struct timespec *);
  if (!real) real = dlvsym(RTLD_NEXT, "pthread_cond_timedwait", "GLIBC_2.3.2");
  struct timespec moved = back(deadline);
  return real(condition, mutex, &moved);
}

int pthread_cond_clockwait(pthread_cond_t *restrict condition, pthread_mutex_t *restrict mutex, clockid_t clock,
                           const struct timespec *restrict deadline) {
  REAL(int, pthread_cond_clockwait, pthread_cond_t *, pthread_mutex_t *, clockid_t, const struct timespec *);
  struct timespec moved = back(deadline);
  return real(condition, mutex, clock, &moved);
}

int pthread_mutex_timedlock(pthread_mutex_t *restrict mutex, const struct timespec *restrict deadline) {
  REAL(int, pthread_mutex_timedlock, pthread_mutex_t *, const struct timespec *);
  struct timespec moved = back(deadline);
  return real(mutex, &moved);
}

int sem_timedwait(sem_t *restrict semaphore, const struct timespec *restrict deadline) {
  REAL(int, sem_timedwait, sem_t *, const struct timespec *);
  struct timespec moved = back(deadline);
  return real(semaphore, &moved);
}

int sem_clockwait(sem_t *restrict semaphore, clockid_t clock, const struct timespec *restrict deadline) {
  REAL(int, sem_clockwait, sem_t *, clockid_t, const struct timespec *);
  struct timespec moved = back(deadline);
  return real(semaphore, clock, &moved);
}
