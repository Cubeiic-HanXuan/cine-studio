# Third-party notice

This backend is a secondary development for CineStudio based on the open-source
project [go-admin](https://github.com/go-admin-team/go-admin) by go-admin-team.

- Upstream repository: https://github.com/go-admin-team/go-admin
- Reference revision: `e39e4669222b0f9b58f9dd66a0c1c179265e49d9` (2026-12-08)
- Upstream license: MIT (see the upstream `LICENSE.md`)
- Go module used: `github.com/go-admin-team/go-admin-core/v2 v2.11.0`
  (JWT middleware, claims helpers, and go-admin conventions)

The CineStudio-specific tables, handlers, configuration encryption, worker
isolation and media-domain integration are original modifications and are
distributed under the repository's license. The go-admin copyright and MIT
permission notice remain applicable to the upstream code and module.

Copyright (c) 2026 go-admin-team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
