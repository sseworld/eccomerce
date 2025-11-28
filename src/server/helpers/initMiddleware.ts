import { NextRequest, NextResponse } from "next/server";

const initMiddleware = (middleware: any) => {
  return (req: NextRequest, res: NextResponse) => {
    new Promise((resolve, reject) => {
      middleware(req, res, (result: any) => {
        if (result instanceof Error) {
          return reject(result);
        }

        return resolve(result);
      });
    });
  };
};

const getParams = (
  req: NextRequest,
  params?: { [key: string]: string | string[] }
) => {
  const queryParams = Object.fromEntries(req.nextUrl.searchParams.entries());
  const routeParams = params || {};
  return { query: queryParams, route: routeParams };
};

export default { initMiddleware };
