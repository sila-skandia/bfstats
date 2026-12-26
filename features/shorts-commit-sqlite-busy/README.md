# Short / recording commit vs SQLITE_BUSY

A finished Short upload that hits `SQLITE_BUSY` on `SaveChanges` was discarded: the catch
deleted the files it had already promoted, and Kestrel answered 499. Collection already
retries the same lock three times.

## Seq Slow 18:00Z 12-08

DetectedAt **18:00:17.965Z**. Window 17:58:47–17:59:47. Pod `bf42-stats-6cf8445f96-rddjm`.
`user_agent_original=node` `is_bot=false`. Hourly **18:00:05 61763 / 133480ms**. Collection
`#12710` 1/3 on `CloseAllTimedOutSessionsAsync` at cycle start, Cycle Information **17:59:50
89 / 96330ms**, retry Fetched **17:59:43**.

Covering hop TraceId `d6203788904335b5685b1134797edbee` `POST /stats/shorts`:

- Start 17:57:07.519 ContentLength **37,044,515**
- Body done 17:58:36.78 (quota / slug SELECTs 0–1ms)
- SaveChangesFailed EventId 10000 at 17:59:38.559 `SQLITE 5/5` (CommandTimeout 60s)
- HTTP **499 / 151,059ms**. Files deleted. Same ContentLength not retried.

In-window recovered 201: Short `5knsspp4ps` **29.7s** (body wait, INSERT 1–4ms after the lock
released). After-window Short `uxh9t9edz2` **12.3s**. 0 HTTP 5xx.

The 151s is mostly the 89s body wait (the Slow ignore for `POST /stats/shorts`) plus 62s on
the lock. The lock is the new part: a completed upload was thrown away while collection's
retry 12s later wrote fine.

## What changed

`SqliteBusy.SaveChangesWithRetriesAsync` saves, and on SQLITE_BUSY waits 1s and tries again,
up to 3 times, logging the SQLITE codes and not the exception (Seq Exceptions is
`@Exception is not null`). Short and recording `CommitAsync` use it after the files are in
place. Exhausted retries delete the files and answer **400** `Try again.` without attaching
the sqlite exception (do not 503 the upload; closed **#101**).

Hop log on a retry that lands: `Short commit succeeded on attempt N after database lock`
(or `Recording commit …`). Do not change `ReceiveAsync`. Do not lower `CommandTimeout(60)`.

## Check

`tests/api/Shorts/ShortCommitBusyTests.cs` holds `BEGIN IMMEDIATE` on a second connection
through the first SaveChanges, then commits; the upload is 201 and the files are there.
