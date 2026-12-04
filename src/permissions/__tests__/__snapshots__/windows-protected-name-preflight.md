| F row | Fault paired with the protected-name conflict | Refusal message |
| --- | --- | --- |
| 1 | configured loader environment | holder-environment-refused |
| 2 | missing release record | No release-gate evidence is registered |
| 2 | refused release record | Release-gate evidence is incomplete |
| 3 | configured overlap with the protected deny | writable-deny-ancestor |
| 3 | working directory missing | Container working directory admission changed or could not be held |
| 4 | invalid holder identity | Extension holder incarnation is invalid or already admitted |
| 5 | cancelled caller | Fixture start cancelled |
| 5 | invalidated caller | Fixture caller admission changed |
| 6 | line-break argument | Container arguments contain a forbidden control character |
| 6 | duplicate holder environment | Container holder environment contains duplicate keys |
| 7 | invalid request environment key | Invalid extension container request |
| 8 | caller request mismatch | Fixture request mismatch |
| 9 | missing supervisor | Native extension supervisor is unavailable |
| 9 | unmeasurable release root | ENOENT: |
| 9 | closed managed-process admission | after shutdown started |
| 9 | closed holder-lifetime admission | Container holder admission is closed: fixture shutdown |
| 9a | obstructed supervisor state | EEXIST: file already exists, mkdir |
| 10 | required process isolation | writable-deny-ancestor |
| G1 | oversized supervisor frame | Supervisor frame exceeds limit |
| G2 | invalid static payload | Native payload hash mismatch |
| G2 | invalid supervisor runtime inventory | Native supervisor runtime inventory changed |
