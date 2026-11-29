import { Piece } from "../piece";

export class Blank extends Piece {
	constructor(coords: string, type: string) {
		super(coords, type);
	}
}