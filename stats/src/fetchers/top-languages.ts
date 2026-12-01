import { excludeRepositories } from "../common/envs.js";
import { CustomError, MissingParamError } from "../common/error.js";
import { retryer } from "../common/retryer.js";
import { logger, request, wrapTextMultiline } from "../common/utils.js";
import type { Lang } from "./types.js";

type Variables = { login: string };

type Edge = { size: number; node: { name: string; color?: string | null } };
type RepoNodeShape = {
	name: string;
	languages: { edges: Edge[] };
	size?: number;
};

/**
 * One language entry as this fetcher returns it: the card's `Lang` plus the
 * `count` this fetcher aggregates. The return type used to be declared as
 * `TopLangData` (i.e. `Record<string, Lang>`), which omitted `count` even
 * though the accumulator below always sets it.
 */
export type TopLangEntry = Lang & { count: number };
type LangAccumulator = Record<string, TopLangEntry>;

const fetcher = (variables: Variables, token?: string) => {
	return request(
		{
			query: `
      query userInfo($login: String!) {
        user(login: $login) {
          repositories(ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false, first: 100) {
            nodes {
              name
              languages(first: 10, orderBy: {field: SIZE, direction: DESC}) {
                edges {
                  size
                  node {
                    color
                    name
                  }
                }
              }
            }
          }
        }
      }
      `,
			variables,
		},
		token ? { Authorization: `token ${token}` } : {},
	);
};

export const fetchTopLanguages = async (
	username: string,
	exclude_repo: string[] = [],
	size_weight = 1,
	count_weight = 0,
	requestToken?: string,
): Promise<LangAccumulator> => {
	if (!username) {
		throw new MissingParamError(["username"]);
	}

	const res = await retryer(fetcher, { login: username }, 0, requestToken);

	if (res?.data?.errors) {
		if (!requestToken) logger.error(res.data.errors);
		const firstError = res.data.errors[0];
		if (firstError?.type === "NOT_FOUND") {
			throw new CustomError(
				firstError.message || "Could not fetch user.",
				CustomError.USER_NOT_FOUND,
			);
		}
		if (firstError?.message) {
			const errorMessage = firstError.message;
			throw new CustomError(
				wrapTextMultiline(errorMessage || "Unknown error", 90, 1)[0] ||
					"Unknown error",
				res?.statusText ?? "",
			);
		}
		throw new CustomError(
			"Something went wrong while trying to retrieve the language data using the GraphQL API.",
			CustomError.GRAPHQL_ERROR,
		);
	}

	const user = res?.data?.data?.user;
	if (!user) {
		throw new CustomError(
			"Could not fetch user data.",
			CustomError.USER_NOT_FOUND,
		);
	}

	let repoNodes =
		(res?.data?.data?.user?.repositories?.nodes as
			| RepoNodeShape[]
			| undefined) ?? [];
	const repoToHide: Record<string, boolean> = {};
	const allExcludedRepos = [...exclude_repo, ...excludeRepositories];

	if (allExcludedRepos) {
		allExcludedRepos.forEach((repoName) => {
			repoToHide[repoName] = true;
		});
	}

	repoNodes = repoNodes
		// sort by a synthetic size if present; default 0 to be safe in strict mode
		.sort(
			(a: RepoNodeShape, b: RepoNodeShape) => (b?.size ?? 0) - (a?.size ?? 0),
		)
		.filter((repo: RepoNodeShape) => !repoToHide[repo.name]);

	const flattened: Edge[] = repoNodes
		.filter((node) => (node.languages?.edges ?? []).length > 0)
		.reduce(
			(accum: Edge[], curr: RepoNodeShape) =>
				accum.concat(curr.languages.edges ?? []),
			[] as Edge[],
		);

	const acc: LangAccumulator = {};
	flattened.forEach((edge) => {
		const langSize = edge.size ?? 0;
		const existingLang = acc[edge.node.name];

		acc[edge.node.name] = {
			name: edge.node.name,
			color: edge.node.color ?? "",
			size: (existingLang?.size ?? 0) + langSize,
			count: (existingLang?.count ?? 0) + 1,
		};
	});

	Object.keys(acc).forEach((name) => {
		const lang = acc[name];
		if (lang) {
			lang.size = lang.size ** size_weight * lang.count ** count_weight;
		}
	});

	const topLangsObj: LangAccumulator = Object.keys(acc)
		.sort((a, b) => {
			const langA = acc[a];
			const langB = acc[b];
			if (!langA || !langB) return 0;
			return langB.size - langA.size;
		})
		.reduce((result: LangAccumulator, key) => {
			const lang = acc[key];
			if (lang) {
				result[key] = lang;
			}
			return result;
		}, {} as LangAccumulator);

	return topLangsObj as LangAccumulator;
};
