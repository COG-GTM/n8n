import { Container } from '@n8n/di';

import { CredentialsEntity } from '../../entities';
import { mockEntityManager } from '../../utils/test-utils/mock-entity-manager';
import { CredentialsRepository } from '../credentials.repository';

describe('CredentialsRepository', () => {
	const entityManager = mockEntityManager(CredentialsEntity);
	const credentialsRepository = Container.get(CredentialsRepository);

	beforeEach(() => {
		jest.resetAllMocks();
		entityManager.find.mockResolvedValue([]);
	});

	describe('findMany', () => {
		it('should only join project members when filtering by project member', async () => {
			await credentialsRepository.findMany({ filter: { projectId: 'project1' } });

			expect(entityManager.find).toHaveBeenLastCalledWith(
				CredentialsEntity,
				expect.objectContaining({
					relations: ['shared', 'shared.project'],
					where: { shared: { projectId: 'project1' } },
				}),
			);

			await credentialsRepository.findMany({
				filter: { withRole: 'credential:user', user: { id: 'user1' } },
			});

			expect(entityManager.find).toHaveBeenLastCalledWith(
				CredentialsEntity,
				expect.objectContaining({
					relations: ['shared', 'shared.project', 'shared.project.projectRelations'],
					where: {
						shared: {
							role: 'credential:user',
							project: { projectRelations: { userId: 'user1' } },
						},
					},
				}),
			);
		});
	});
});
