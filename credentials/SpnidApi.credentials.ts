import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class SpnidApi implements ICredentialType {
	name = 'spnidApi';

	displayName = 'Spnid API';

	icon: Icon = { light: 'file:../icons/spnid.svg', dark: 'file:../icons/spnid.dark.svg' };

	documentationUrl = 'https://spnid.com/developers/guides';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Your Spnid API key. Create one in your seller dashboard under API keys. Test keys (spk_test_…) work on your test shop.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://api.spnid.com',
			url: '/v1/me',
			method: 'GET',
		},
		rules: [
			{
				type: 'responseCode',
				properties: {
					value: 401,
					message: 'The API key is not valid.',
				},
			},
			// With a wrong key n8n sends the request twice in the same second, and
			// the second one meets the limit for requests without a valid key (429).
			{
				type: 'responseCode',
				properties: {
					value: 429,
					message:
						'The API key is not valid, or too many requests were sent. Check the key and try again in a moment.',
				},
			},
		],
	};
}
