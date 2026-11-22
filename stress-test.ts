import http from "k6/http";
import type { Response } from "k6/http";
import { check, sleep } from "k6";

// 1. Define thresholds (your SLOs) and load stages
export const options = {
  stages: [
    { duration: "1m", target: 20 }, // Warm up
    { duration: "2m", target: 50 }, // Normal load
    { duration: "3m", target: 100 }, // Push it
    { duration: "3m", target: 200 }, // Break it (Stress)
    { duration: "2m", target: 0 }, // Cool down
  ],
  thresholds: {
    http_req_duration: ["p(95)<3000"], // 95% of requests must finish under 3s
    http_req_failed: ["rate<0.01"], // Less than 1% error rate
  },
};

// 2. Setup: Log in ONCE and return the auth cookie
export function setup() {
  const loginRes = http.post(
    "http://localhost:5002/api/auth/sign-in/email",
    JSON.stringify({
      email: "k6@gmail.com",
      password: "k6@gmail.com",
    }),
    {
      headers: { "Content-Type": "application/json" },
    },
  );

  // Check login was successful
  check(loginRes, { "logged in": (r: Response) => r.status === 200 });

  const cookie = Object.values(loginRes.cookies)
    .flat()
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");

  return { cookie };
}

// 3. The actual load test logic
export default function (data: { cookie: string }) {
  const createJobRes = http.post(
    "http://localhost:5002/api/jobs",
    JSON.stringify({
      name: `load-test-${crypto.randomUUID().split("-")[0]}`,
      cronExpression: "* * * * *",
      httpCommand: "https://httpbin.org/delay/1",
      httpMethod: "GET",
    }),

    {
      headers: {
        "Content-Type": "application/json",
        Cookie: data.cookie,
      },
      tags: { name: "createJob" },
    },
  );

  check(createJobRes, {
    "job created": (r: Response) => r.status === 201,
  });

  if (createJobRes.status === 201) {
    const jobId = createJobRes.json("data.id");

    const runRes = http.post(`http://localhost:5002/api/jobs/${jobId}`, null, {
      headers: { Cookie: data.cookie },
      tags: { name: "runJob" },
    });

    check(runRes, {
      "job triggered": (r: Response) => r.status === 202 || r.status === 200,
    });
  }

  // Think time (simulate a real user pausing)
  sleep(1);
}
